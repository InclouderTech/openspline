"""Start an expiring AWS-hosted Pipecat/WebRTC room and issue a private invitation."""

import argparse
import html
import json
import os
import secrets
import time
from pathlib import Path

from botocore.exceptions import ClientError
from dotenv import load_dotenv

import cloud

ROOT = Path(__file__).resolve().parent
HOME = Path(os.environ.get("STUDIO_HOME", Path.home() / ".local/share/openspline-hindi"))
load_dotenv(HOME / "cloud.env", interpolate=False)
cloud.REGION = os.getenv("RTC_REGION", cloud.REGION)
if cloud.REGION not in ("ap-south-1", "us-east-1"):
    raise ValueError("Unsupported room region")
ROOM = HOME / "rtc"
PORT = 41533


class Room(cloud.Cloud):
    bootstrap = cloud.BOOT.replace("bash gpu/install.sh", "bash boot.sh")
    group_path = ROOM / "network.json"

    def __init__(self):
        ROOM.mkdir(parents=True, exist_ok=True, mode=0o700)
        super().__init__(ROOM)

    def group(self):
        if self.group_path.exists():
            return json.loads(self.group_path.read_text())["id"]
        subnet = os.environ["STUDIO_SUBNETS"].split(",")[0]
        vpc = self.ec2.describe_subnets(SubnetIds=[subnet])["Subnets"][0]["VpcId"]
        name = "hindi-rtc-" + secrets.token_hex(10)
        result = self.ec2.create_security_group(
            GroupName=name, Description="Temporary authenticated WebRTC media", VpcId=vpc,
            TagSpecifications=[dict(ResourceType="security-group", Tags=[dict(Key="Name", Value=name)])])
        group = result["GroupId"]
        self.group_path.write_text(json.dumps(dict(id=group, name=name)))
        self.ec2.authorize_security_group_ingress(
            GroupId=group, IpProtocol="udp", FromPort=PORT, ToPort=PORT, CidrIp="0.0.0.0/0")
        return group

    def payload(self, sign):
        # The VM has no IAM role or long-term credential. Give its session only
        # speech and inference permissions. No permission to read S3 or manage AWS.
        policy = dict(Version="2012-10-17", Statement=[dict(Effect="Allow", Resource="*", Action=[
            "transcribe:StartStreamTranscription", "polly:SynthesizeSpeech", "polly:DescribeVoices",
            "bedrock:InvokeModelWithResponseStream", "bedrock:InvokeModel", "bedrock:CountTokens"])])
        keys = cloud.session().client("sts").get_federation_token(
            Name="HindiRTC-" + secrets.token_hex(5), DurationSeconds=2000,
            Policy=json.dumps(policy))["Credentials"]
        tmp = {k:keys[k] for k in ("AccessKeyId", "SecretAccessKey", "SessionToken")}
        settings = dict(port=PORT, region=cloud.REGION, expires=int(self.current()["start"] + 1800),
                        offer=sign("offer", "get_object"), answer=sign("answer"), status=sign("status"),
                        auth=secrets.token_urlsafe(32))
        (ROOM / "auth").write_text(settings["auth"])
        files = {name:(ROOT / name).read_bytes() for name in
                 ("cloud.py", "conversation.py", "aws_speech.py", "speech.py", "asha.png")}
        for name in ("boot.sh", "renderer.py", "listening.py", "session.py", "media.py", "recognizer.py", "turbo.py"):
            files[name] = (ROOT / "hosted" / name).read_bytes().replace(b"\r\n", b"\n")
        if os.getenv("STUDIO_MAYA"):
            files["maya.png"] = Path(os.environ["STUDIO_MAYA"]).read_bytes()
        files["voice.txt"] = (ROOT / "requirements.txt").read_text().split("../../packages")[0].encode()
        files["temporary.json"] = json.dumps(tmp).encode()
        return cloud.package(settings, files)

    def publish(self, dest):
        self.connect()
        info = self.current()
        if not info:
            raise RuntimeError("No active session")
        bucket = info["bucket"]
        seconds = int(info["start"] + 1800 - time.time())
        if seconds < 10:
            raise RuntimeError("Session expired")

        def sign(key, method="get_object"):
            return self.s3.generate_presigned_url(method, Params=dict(Bucket=bucket, Key=key),
                                                 ExpiresIn=seconds)

        config = dict(offer=sign("offer", "put_object"), answer=sign("answer"),
                      auth=(ROOM / "auth").read_text(), expires=int(info["start"]+1800),
                      maya=bool(os.getenv("STUDIO_MAYA")))
        for name, path in (("asha", ROOT / "asha.png"), ("maya", os.getenv("STUDIO_MAYA"))):
            if path:
                self.s3.put_object(Bucket=bucket, Key=name+".png", Body=Path(path).read_bytes(),
                                   ContentType="image/png", CacheControl="private, no-store")
                config[name] = sign(name+".png")
        page = (ROOT / "hosted/room.html").read_text().replace("__ROOM_CONFIG__", json.dumps(config))
        if cloud.REGION == "us-east-1":
            page = page.replace("Mumbai", "N. Virginia")
        self.s3.put_object(Bucket=bucket, Key="call.html", Body=page.encode(),
                           ContentType="text/html; charset=utf-8", CacheControl="private, no-store")
        url = sign("call.html")
        (ROOM / "invite").write_text(url)
        dest.write_text('<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">'
                        '<title>Hindi Studio on AWS</title><a href="' + html.escape(url) +
                        '">Open the private AWS call</a><script>location.replace(document.links[0].href)</script>')

    def clean(self):
        self.connect()
        self.stop()
        for name in ("auth", "invite"):
            (ROOM / name).unlink(missing_ok=True)
        if self.group_path.exists():
            record = json.loads(self.group_path.read_text())
            for _ in range(75):
                try:
                    group = self.ec2.describe_security_groups(GroupIds=[record["id"]])["SecurityGroups"][0]
                    if group["GroupName"] != record["name"] or not record["name"].startswith("hindi-rtc-"):
                        raise RuntimeError("Unexpected security group")
                    self.ec2.delete_security_group(GroupId=record["id"])
                except ClientError as e:
                    code = e.response["Error"]["Code"]
                    if code == "DependencyViolation":
                        time.sleep(6)
                        continue
                    if code != "InvalidGroup.NotFound":
                        raise
                self.group_path.unlink()
                break

    def watch(self):
        initial = self.current()
        last = ""
        while initial and self.current() == initial:
            if time.time() > initial["start"] + 1800:
                break
            try:
                status = json.loads(self.read("status") or "{}")
                if status.get("stage") != last:
                    last = status.get("stage")
                    print(last or "booting", flush=True)
                if last in ("off", "failed"):
                    break
            except Exception:
                pass
            time.sleep(8)
        if initial and self.current() == initial:
            self.clean()


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["start", "stop", "watch", "publish", "status"])
    parser.add_argument("--invite", type=Path, default=ROOM / "AWS-call.html")
    args = parser.parse_args()
    room = Room()
    if args.action == "stop":
        room.clean()
    elif args.action == "watch":
        room.watch()
    elif args.action == "status":
        print(json.loads(room.read("status") or "{}").get("stage", "offline or booting"))
    else:
        if args.action == "start":
            if room.current() or (HOME / "worker.json").exists():
                raise SystemExit("An instance is already allocated")
            try:
                options = (("p5.4xlarge",) if cloud.REGION == "us-east-1" else
                           ("g7e.2xlarge", "g7.2xlarge", "g6e.2xlarge", "g6e.xlarge"))
                for instance in options:
                    room.live_type = instance
                    try:
                        room.start(live=True)
                        break
                    except RuntimeError as exc:
                        if str(exc) != "No GPU capacity":
                            raise
                        print("Unavailable", instance, flush=True)
                if not room.current():
                    raise RuntimeError("No Mumbai capacity")
            except Exception:
                room.clean()
                raise
            print("Starting", room.live_type, flush=True)
        room.publish(args.invite)
