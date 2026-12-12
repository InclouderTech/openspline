"""Single-owner Mumbai GPU. AWS credentials stay in the local process."""

import base64
import csv
import hashlib
import io
import json
import os
import tarfile
import time
import uuid
from pathlib import Path
from threading import Lock

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
REGION = "ap-south-1"
PREFIX = "os-hindi-pro-"
TYPE = "g5.2xlarge"
LIVE_TYPE = "g6e.2xlarge"
BOOT = """#!/bin/bash
set -eu
umask 077
shutdown -P +30
mkdir -p /opt/hindi
cd /opt/hindi
finish() {
    rc=$?
    trap - EXIT
    set +e
    if [ "$rc" != 0 ]; then
        python3 gpu/worker.py failed
        tail -c 5500 run.log > failure.log
        curl -fsS --max-time 20 --upload-file failure.log 'FAILURE_URL'
    fi
    shutdown -P now
}
trap finish EXIT
exec >>run.log 2>&1
curl -fsS --retry 3 --max-time 100 'BOOT_URL' -o input.tgz
echo 'DIGEST  input.tgz' | sha256sum -c -
tar -xzf input.tgz
timeout -k 10s 28m bash gpu/install.sh
"""


def session():
    path = os.getenv("STUDIO_AWS_CSV")
    if not path:
        return boto3.Session(region_name=REGION)
    with Path(path).open(encoding="utf-8-sig") as f:
        keys = next(csv.DictReader(f))
    return boto3.Session(aws_access_key_id=keys["Access key ID"].strip(),
                         aws_secret_access_key=keys["Secret access key"].strip(),
                         region_name=REGION)


def package(endpoints, extras=None):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w:gz") as tar:
        def add(name, data):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))

        add("endpoints.json", json.dumps(endpoints).encode())
        for name, data in (extras or {}).items():
            add(name, data)
        for path in (HERE / "gpu").glob("*"):
            if path.name in ("render.py", "install.sh", "worker.py", "pro_live.py"):
                add("gpu/" + path.name, path.read_bytes().replace(b"\r\n", b"\n"))
        for filename in ("server.txt", "cu126.txt", "cu128.txt"):
            add("requirements/" + filename, (ROOT / "requirements" / filename).read_bytes())
        for subdir in ("packages/server/src", "packages/python/src"):
            for path in (ROOT / subdir).rglob("*"):
                if path.suffix in (".py", ".yaml") and path.is_file() and not path.is_symlink():
                    add(path.relative_to(ROOT).as_posix(), path.read_bytes())
    return stream.getvalue()


class Cloud:
    bootstrap = BOOT
    live_type = LIVE_TYPE

    def __init__(self, home):
        self.state = home / "worker.json"
        self.lock = Lock()
        self.stage = "off"
        self.progress = {}
        self.ec2 = self.s3 = None

    def connect(self):
        if self.s3 is None:
            auth = session()
            config = Config(connect_timeout=6, read_timeout=35, retries={"max_attempts": 2})
            account = os.environ.get("STUDIO_ACCOUNT")
            if account and auth.client("sts", config=config).get_caller_identity()["Account"] != account:
                raise ValueError("The AWS account does not match the local configuration")
            self.ec2 = auth.client("ec2", config=config)
            self.s3 = auth.client("s3", config=config.merge(Config(
                signature_version="s3v4", s3={"addressing_style": "virtual"})))

    def current(self):
        if not self.state.exists():
            return None
        info = json.loads(self.state.read_text())
        if not info["bucket"].startswith(PREFIX) or len(info["bucket"]) != len(PREFIX) + 24:
            raise ValueError("Invalid worker record")
        return info

    def save(self, info):
        tmp = self.state.with_suffix(".tmp")
        tmp.write_text(json.dumps(info))
        tmp.replace(self.state)

    def start(self, live=False):
        with self.lock:
            if self.current():
                return
            self.stage = "launching"
            try:
                self.connect()
                self.launch(live=live)
            except Exception:
                self.stage = "failed"
                self._stop()
                raise

    def group(self):
        group = os.environ["STUDIO_SG"]
        sg = self.ec2.describe_security_groups(GroupIds=[group])["SecurityGroups"][0]
        if sg["IpPermissions"]:
            raise ValueError("Worker needs a security group with no inbound rules")
        return group

    def payload(self, sign):
        return package(dict(request=sign("request", "get_object"),
                            status=sign("status"), movie=sign("movie")))

    def launch(self, live=False):
        subnet_ids = os.environ["STUDIO_SUBNETS"].split(",")
        group = self.group()
        ami = os.environ["STUDIO_AMI"]
        image = self.ec2.describe_images(Owners=["amazon"], ImageIds=[ami])["Images"][0]
        if not image["Name"].startswith("Deep Learning Base OSS Nvidia Driver GPU AMI (Ubuntu 22.04)"):
            raise ValueError("Use an Amazon Deep Learning Base GPU AMI")
        name = PREFIX + uuid.uuid4().hex[:24]
        instance_type = self.live_type if live else TYPE
        info = dict(bucket=name, start=time.time(), instance=None, live=live, instance_type=instance_type)
        region_opts = {} if REGION == "us-east-1" else {"CreateBucketConfiguration":{"LocationConstraint":REGION}}
        self.s3.create_bucket(Bucket=name, **region_opts)
        self.save(info)
        self.s3.put_public_access_block(Bucket=name, PublicAccessBlockConfiguration=dict(
            BlockPublicAcls=True, IgnorePublicAcls=True, BlockPublicPolicy=True,
            RestrictPublicBuckets=True))
        self.s3.put_bucket_lifecycle_configuration(Bucket=name, LifecycleConfiguration={
            "Rules": [dict(ID="expire", Filter={"Prefix": ""}, Status="Enabled", Expiration={"Days": 1})]
        })

        def sign(key, action="put_object"):
            return self.s3.generate_presigned_url(action, Params=dict(Bucket=name, Key=key),
                                                  ExpiresIn=2400)

        data = self.payload(sign)
        self.s3.put_object(Bucket=name, Key="boot", Body=data)
        script = (self.bootstrap.replace("DIGEST", hashlib.sha256(data).hexdigest())
                  .replace("BOOT_URL", sign("boot", "get_object"))
                  .replace("FAILURE_URL", sign("failure")))
        for subnet in subnet_ids:
            try:
                r = self.ec2.run_instances(
                    MinCount=1, MaxCount=1, ImageId=ami, InstanceType=instance_type,
                    NetworkInterfaces=[dict(DeviceIndex=0, AssociatePublicIpAddress=True,
                                            SubnetId=subnet, Groups=[group], DeleteOnTermination=True)],
                    BlockDeviceMappings=[dict(DeviceName=image["RootDeviceName"], Ebs=dict(
                        VolumeSize=100, VolumeType="gp3", DeleteOnTermination=True, Encrypted=True))],
                    MetadataOptions=dict(HttpTokens="required", HttpPutResponseHopLimit=1),
                    InstanceInitiatedShutdownBehavior="terminate",
                    TagSpecifications=[dict(ResourceType=t, Tags=[dict(Key="Name", Value=name),
                                       dict(Key="Purpose", Value="OpenSpline-Hindi-Pro")])
                                       for t in ("instance", "volume")],
                    ClientToken=name + "-" + subnet, UserData=script)
                info["instance"] = r["Instances"][0]["InstanceId"]
                self.save(info)
                self.stage = "booting"
                return
            except ClientError as e:
                if e.response["Error"]["Code"] not in ("InsufficientInstanceCapacity", "Unsupported"):
                    raise
        raise RuntimeError("No GPU capacity")

    def read(self, key):
        self.connect()
        info = self.current()
        if not info:
            return b""
        try:
            return self.s3.get_object(Bucket=info["bucket"], Key=key)["Body"].read()
        except self.s3.exceptions.NoSuchKey:
            return b""

    def refresh(self):
        info = self.current()
        if not info:
            return
        if time.time() - info["start"] >= 1800:
            self.stop()
            return
        raw = self.read("status")
        if raw:
            self.progress = json.loads(raw)
            self.stage = self.progress["stage"]
            if self.stage in ("off", "failed"):
                final = self.stage
                self.stop()
                return final
        elif time.time() - info["start"] > 300:
            self.stop()
            return "failed"

    def render(self, face, audio, size, seed):
        with self.lock:
            self.connect()
            info = self.current()
            if not info:
                raise RuntimeError("GPU offline")
            bucket = info["bucket"]
            job = uuid.uuid4().hex
            request = dict(id=job, face=base64.b64encode(face).decode(),
                           audio=base64.b64encode(audio).decode(), size=size, seed=seed)
            self.s3.put_object(Bucket=bucket, Key="request", Body=json.dumps(request).encode())
            try:
                while time.time() < info["start"] + 1800:
                    if not self.current() or self.stage in ("failed", "off"):
                        break
                    data = json.loads(self.read("status") or b"{}")
                    if data.get("id") == job:
                        self.progress = data
                        self.stage = data["stage"]
                        if self.stage == "complete":
                            return self.read("movie"), data["metrics"]
                        if self.stage == "error":
                            break
                    time.sleep(2)
                raise RuntimeError("Render failed or timed out")
            finally:
                if self.current() == info:
                    for key in ("request", "movie"):
                        self.s3.delete_object(Bucket=bucket, Key=key)

    def stop(self):
        with self.lock:
            self._stop()

    def _stop(self):
        info = self.current()
        if not info:
            return
        self.connect()
        name = info["bucket"]
        instances = self.ec2.describe_instances(Filters=[
            dict(Name="tag:Name", Values=[name]),
            dict(Name="tag:Purpose", Values=["OpenSpline-Hindi-Pro"]),
            dict(Name="instance-state-name", Values=["pending", "running", "stopping", "stopped"])
        ])
        for r in instances["Reservations"]:
            for i in r["Instances"]:
                if info["instance"] in (None, i["InstanceId"]):
                    self.ec2.terminate_instances(InstanceIds=[i["InstanceId"]])
        try:
            objects = self.s3.list_objects_v2(Bucket=name).get("Contents", [])
            if objects:
                self.s3.delete_objects(Bucket=name, Delete={"Objects": [{"Key": o["Key"]} for o in objects]})
            self.s3.delete_bucket(Bucket=name)
        except self.s3.exceptions.NoSuchBucket:
            pass
        self.state.unlink(missing_ok=True)
        self.stage = "off"
        self.progress = {}
