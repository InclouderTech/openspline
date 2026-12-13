"""Run Hindi Studio on one GPU VM with private sign-in and a public test URL."""

import argparse
import base64
import hashlib
import io
import json
import os
import secrets
import tarfile
import time
from pathlib import Path

from dotenv import load_dotenv
import cloud

ROOT = Path(__file__).resolve().parent
HOME = Path(os.environ.get("STUDIO_HOME", Path.home() / ".local/share/openspline-hindi"))
load_dotenv(HOME / "cloud.env", interpolate=False)
DIR = HOME / "vm"
DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
RECORD = DIR / "machine.json"
AZ = os.getenv("STUDIO_PRIVATE_AZ", "ap-south-1a")


class Machine:
    def __init__(self):
        self.cfg = json.loads(RECORD.read_text()) if RECORD.is_file() else {}
        cloud.REGION = self.cfg.get("region", os.getenv("STUDIO_REGION", cloud.REGION))
        self.session = cloud.session()
        client = self.session.client
        self.ec = client("ec2")
        account = self.session.client("sts").get_caller_identity()["Account"]
        if not os.environ.get("STUDIO_ACCOUNT") or account != os.environ["STUDIO_ACCOUNT"]:
            raise RuntimeError("Wrong AWS account")
        if self.cfg and self.cfg["account"] != account:
            raise RuntimeError("Unrelated state")
        if not self.cfg:
            self.save(account=account, tag="hindi-vm-"+secrets.token_hex(8), zone=AZ,region=cloud.REGION)

    def save(self, **values):
        self.cfg.update(values)
        tmp = RECORD.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.cfg))
        tmp.replace(RECORD)

    def tags(self, *kinds):
        return [dict(ResourceType=k, Tags=[dict(Key="Name", Value=self.cfg["tag"]),
                     dict(Key="Purpose", Value="OpenSpline-Private")]) for k in kinds]

    def instance(self, key):
        return self.ec.describe_instances(InstanceIds=[self.cfg[key]])["Reservations"][0]["Instances"][0]

    def volume(self):
        return self.ec.describe_volumes(VolumeIds=[self.cfg["disk"]])["Volumes"][0]

    def progress(self, key):
        item = self.instance(key)
        print(key, item["State"]["Name"], "public IP" if item.get("PublicIpAddress") else "no public IP",
              self.volume()["State"], flush=True)
        result = self.ec.get_console_output(InstanceId=self.cfg[key], Latest=True).get("Output","")
        lines = [s[s.find("ROOM_"):] for s in result.splitlines() if "ROOM_" in s and "echo " not in s]
        for line in lines[-15:]:
            print(line[:195])
        return result

    def attach(self, key):
        ident = self.cfg[key]
        self.ec.get_waiter("instance_running").wait(InstanceIds=[ident],
            WaiterConfig=dict(Delay=3,MaxAttempts=34))
        self.ec.attach_volume(Device="/dev/sdf", VolumeId=self.cfg["disk"], InstanceId=ident)

    def build(self):
        if "builder" in self.cfg:
            raise RuntimeError("A builder is already registered")
        subnets = self.ec.describe_subnets(SubnetIds=os.environ["STUDIO_SUBNETS"].split(","))["Subnets"]
        subnet = next(s for s in subnets if s["AvailabilityZone"]==self.cfg["zone"])
        sg = os.environ["STUDIO_SG"]
        if self.ec.describe_security_groups(GroupIds=[sg])["SecurityGroups"][0]["IpPermissions"]:
            raise RuntimeError("The disposable builder must have zero inbound rules")
        images = self.ec.describe_images(Owners=["099720109477"], Filters=[
            dict(Name="name", Values=["ubuntu/images/hvm-ssd/ubuntu-jammy-22.04-amd64-server-*"]),
            dict(Name="state",Values=["available"])])["Images"]
        image = max(images,key=lambda a:a["CreationDate"])
        if "disk" not in self.cfg:
            vol = self.ec.create_volume(AvailabilityZone=self.cfg["zone"], Encrypted=True, Size=65,
                     VolumeType="gp3", Throughput=250, TagSpecifications=self.tags("volume"))
            self.save(disk=vol["VolumeId"], vpc=subnet["VpcId"])
        data = (ROOT/"private/build.sh").read_text().replace("VOLUME_SERIAL",self.cfg["disk"].replace("-",""))
        result = self.ec.run_instances(ImageId=image["ImageId"],InstanceType="c6i.2xlarge",
            MinCount=1,MaxCount=1,UserData=data,InstanceInitiatedShutdownBehavior="terminate",
            TagSpecifications=self.tags("instance","volume"),MetadataOptions=dict(HttpTokens="required"),
            NetworkInterfaces=[dict(DeviceIndex=0,Groups=[sg],SubnetId=subnet["SubnetId"],
                DeleteOnTermination=True,AssociatePublicIpAddress=True)],
            BlockDeviceMappings=[dict(DeviceName=image["RootDeviceName"],Ebs=dict(
                VolumeType="gp3",VolumeSize=12,Encrypted=True,DeleteOnTermination=True))])
        self.save(builder=result["Instances"][0]["InstanceId"])
        self.attach("builder")
        print("Preparing public model and dependency disk",flush=True)

    def launch(self, *, fresh=False, families=("g6e.xlarge","g6e.2xlarge","g6.2xlarge","g5.2xlarge","g6.xlarge","g5.xlarge"), keep=False):
        import ipaddress
        import subprocess
        import urllib.request
        if "gpu" in self.cfg or self.volume()["State"] != "available":
            raise RuntimeError("GPU allocated or dependency disk is busy")
        subnet = next(s for s in self.ec.describe_subnets(
            SubnetIds=os.environ["STUDIO_SUBNETS"].split(","))["Subnets"] if s["AvailabilityZone"]==self.cfg["zone"])
        if subnet["VpcId"]!=self.cfg["vpc"]:
            raise RuntimeError("Unexpected subnet")
        with urllib.request.urlopen("https://checkip.amazonaws.com",timeout=6) as r:
            ip = ipaddress.IPv4Address(r.read().decode().strip())
        if not ip.is_global:
            raise RuntimeError("A public IPv4 address is needed for setup")
        key = DIR/"setup"
        if not key.exists():
            subprocess.run(["ssh-keygen","-q","-t","ed25519","-N","","-f",str(key)],check=True)
        if not self.cfg.get("group"):
            sg = self.ec.create_security_group(GroupName=self.cfg["tag"], VpcId=self.cfg["vpc"],
                Description="Temporary VM test with direct WebRTC",TagSpecifications=self.tags("security-group"))["GroupId"]
            self.save(group=sg, admin=str(ip)+"/32")
            self.ec.authorize_security_group_ingress(GroupId=sg,IpPermissions=[
                dict(IpProtocol="udp",FromPort=41533,ToPort=41533,IpRanges=[dict(CidrIp="0.0.0.0/0")]),
                dict(IpProtocol="tcp",FromPort=22,ToPort=22,IpRanges=[dict(CidrIp=self.cfg["admin"])])])
        script = """#!/bin/bash
set -eu
shutdown -P +45
echo 'PUBKEY' >>/home/ubuntu/.ssh/authorized_keys
chmod 600 /home/ubuntu/.ssh/authorized_keys
chown ubuntu:ubuntu /home/ubuntu/.ssh/authorized_keys
echo "ROOM_HOST $(cut -d ' ' -f 1,2 /etc/ssh/ssh_host_ed25519_key.pub)" > /dev/console
mkdir -p /opt/hindi
for n in $(seq 1 120); do
 if [ -b /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_DISK ]; then
    PREPARE
    mount /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_DISK /opt/hindi
    echo ROOM_MOUNTED > /dev/console
    exit 0
 fi
 sleep 1
done
exit 1
""".replace("PREPARE", ("dev=/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_DISK; "
                        'test -z "$(blkid -s TYPE -o value "$dev" || true)"; mkfs.ext4 -q "$dev"') if fresh else ":").replace(
            "PUBKEY", " ".join(key.with_suffix(".pub").read_text().split()[:2])).replace(
            "DISK",self.cfg["disk"].replace("-",""))
        if keep:
            script = script.replace("shutdown -P +45",":")
            if fresh:
                command = self.installer()
                script = script.replace("    exit 0", "    cat >/opt/hindi/setup.sh <<'SETUP_SCRIPT'\n"+command+
                    "\nSETUP_SCRIPT\n    systemd-run --unit=hindi-install --collect /bin/bash /opt/hindi/setup.sh\n    exit 0")
        ami = self.ec.describe_images(ImageIds=[os.environ["STUDIO_AMI"]],Owners=["amazon"])["Images"][0]
        if not ami["Name"].startswith("Deep Learning Base OSS Nvidia Driver GPU AMI (Ubuntu 22.04)"):
            raise RuntimeError("Unexpected GPU image")
        if fresh:
            vol = self.volume()
            self.require_tag(vol)
            if vol.get("SnapshotId") or vol["State"]!="available":
                raise RuntimeError("Use a newly allocated blank disk for fresh setup")
        for family in families:
            try:
                resp = self.ec.run_instances(ImageId=ami["ImageId"],InstanceType=family,
                    MinCount=1,MaxCount=1,UserData=script,InstanceInitiatedShutdownBehavior="stop" if keep else "terminate",
                    TagSpecifications=self.tags("instance","volume"),MetadataOptions=dict(HttpTokens="required"),
                    NetworkInterfaces=[dict(DeviceIndex=0,Groups=[self.cfg["group"]],SubnetId=subnet["SubnetId"],
                        DeleteOnTermination=True,AssociatePublicIpAddress=True)],
                    BlockDeviceMappings=[dict(DeviceName=ami["RootDeviceName"],Ebs=dict(
                        VolumeType="gp3",VolumeSize=100,Encrypted=True,DeleteOnTermination=True))])
                break
            except cloud.ClientError as exc:
                if exc.response["Error"]["Code"] not in ("InsufficientInstanceCapacity","Unsupported") or family==families[-1]:
                    raise
        self.save(gpu=resp["Instances"][0]["InstanceId"],family=family,start=int(time.time()),keep=keep)
        self.attach("gpu")
        item = self.instance("gpu")
        self.save(public=item["PublicIpAddress"], local=item["PrivateIpAddress"])
        print(family,"assigned",flush=True)
        self.trust()

    @staticmethod
    def installer():
        script=(ROOT/"private/build.sh").read_text()
        install=script[script.index("export UV_HTTP_TIMEOUT="):]
        return ("set -eu -o pipefail\numask 077\ncd /opt/hindi\n"
                "say(){ echo ROOM_BUILD \"$@\"; }\n"+install)

    def install(self):
        self.command("sudo tee /opt/hindi/setup.sh >/dev/null",self.installer().encode())
        self.command("sudo systemd-run --unit=hindi-install --collect /bin/bash /opt/hindi/setup.sh")

    def trust(self):
        import re
        for i in range(70):
            log = self.ec.get_console_output(InstanceId=self.cfg["gpu"],Latest=True).get("Output","")
            host = re.search(r"ROOM_HOST (ssh-ed25519 [A-Za-z0-9+/=]{50,})",log)
            if host and "ROOM_MOUNTED" in log:
                (DIR/"known_hosts").write_text(self.cfg["public"]+" "+host.group(1)+"\n")
                print("Matched VM host key and attached model disk")
                return
            time.sleep(3)
        raise TimeoutError("Waiting for host key")

    def command(self, command, data=None):
        import subprocess
        options=[]
        env=os.environ.copy()
        if self.cfg.get("endpoint"):
            import shutil
            import shlex
            # Maintenance access after the provisioning key has been removed.
            if self.cfg.get("sealed"):
                result = self.session.client("ec2-instance-connect").send_ssh_public_key(
                    InstanceId=self.cfg["gpu"], InstanceOSUser="ubuntu", AvailabilityZone=self.cfg["zone"],
                    SSHPublicKey=" ".join((DIR/"setup.pub").read_text().split()[:2]))
                if not result.get("Success"):
                    raise RuntimeError("Unable to authorize the temporary maintenance key")
            cli=shutil.which("aws") or str(DIR/"aws/dist/aws")
            credentials=self.session.get_credentials().get_frozen_credentials()
            env.update(AWS_ACCESS_KEY_ID=credentials.access_key,AWS_SECRET_ACCESS_KEY=credentials.secret_key,
                       AWS_DEFAULT_REGION=cloud.REGION,AWS_PAGER="")
            if credentials.token:
                env["AWS_SESSION_TOKEN"]=credentials.token
            options=["-oProxyCommand="+shlex.join([cli,"ec2-instance-connect","open-tunnel",
                     "--private-ip-address",self.cfg["local"],"--instance-connect-endpoint-id",self.cfg["endpoint"]])]
        return subprocess.run(["ssh",*options,"-oBatchMode=yes","-oIdentitiesOnly=yes","-oConnectTimeout=20",
              "-oStrictHostKeyChecking=yes","-oUserKnownHostsFile="+str(DIR/"known_hosts"),
              "-i",str(DIR/"setup"),"ubuntu@"+self.cfg["public"],command],
              input=data,capture_output=True,env=env,timeout=100,check=True).stdout.decode(errors="replace")

    def deploy(self):
        import subprocess
        if not (DIR/"code").exists():
            (DIR/"code").write_text(secrets.token_hex(7))
        code = (DIR/"code").read_text()
        files = {}
        files.update({k:(ROOT/k).read_bytes() for k in (
            "conversation.py","aws_speech.py","cloud.py","speech.py","probe_rtc.py","deploy_rtc.py")})
        for sub in ("hosted","private"):
            for path in (ROOT/sub).iterdir():
                if path.is_file() and path.suffix in (".py",".html",".sh") and path.name not in ("build.sh","boot.sh"):
                    files[path.name] = path.read_bytes().replace(b"\r\n",b"\n")
        files["pro_live.py"] = (ROOT/"gpu/pro_live.py").read_bytes()
        if self.cfg.get("region")=="us-east-1":
            for name in ("login.html","room.html"):
                files[name]=files[name].replace(b"AWS Mumbai",b"AWS Northern Virginia")
        files["instance.env"] = (("" if self.cfg.get("family","").startswith("g6e.") else "export ONLY_LITE=1\n")+
                               "BIND_IP="+self.cfg["local"]+"\nADVERTISE_IP="+self.cfg["public"]+
                               "\nROOM_EXPIRES="+str(0 if self.cfg.get("keep") else self.cfg["start"]+2650)+"\n").encode()
        files["access.sha256"] = hashlib.sha256(code.encode()).hexdigest().encode()
        files["asha.png"] = (ROOT/"asha.png").read_bytes()
        files["maya.png"] = Path(os.environ["STUDIO_MAYA"]).read_bytes()
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf,mode="w:gz") as tf:
            for name, content in files.items():
                path = name if name in ("asha.png","maya.png","access.sha256") else "app/"+name
                meta = tarfile.TarInfo(path)
                meta.size, meta.mode = len(content),0o600
                tf.addfile(meta,io.BytesIO(content))
        self.command("sudo mountpoint -q /opt/hindi && sudo tar -xzf - -C /opt/hindi",buf.getvalue())
        restart = "-p Restart=on-failure -p RestartSec=4 " if self.cfg.get("keep") else ""
        self.command("sudo systemctl stop hindi-web.service 2>/dev/null || true; "
                     "sudo systemd-run --unit=hindi-web --collect -p KillMode=control-group "+restart+
                     "/bin/bash /opt/hindi/app/run.sh")
        print("Application copied and started")

    def tunnel(self):
        self.command("""set -e
cd /tmp
curl -fsSL --retry 3 --max-time 60 https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/cloudflared-linux-amd64 -o tunnel.bin
echo '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef  tunnel.bin' | sha256sum -c -
sudo install -m755 tunnel.bin /usr/local/bin/cloudflared
sudo systemd-run --unit=hindi-tunnel --collect -p DynamicUser=yes /usr/local/bin/cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8088""")
        self.url()

    def url(self):
        import re
        for _ in range(10):
            log=self.command("sudo journalctl -u hindi-tunnel -o cat -n 35 --no-pager")
            matches=re.findall(r"https://[a-z0-9-]+\.trycloudflare\.com",log)
            if matches:
                self.save(url=matches[-1])
                print(matches[-1])
                return
            time.sleep(2)
        raise RuntimeError("No tunnel running")

    def seal(self):
        """Close the setup port as soon as verification is complete."""
        sg = self.cfg["group"]
        row = self.ec.describe_security_groups(GroupIds=[sg])["SecurityGroups"][0]
        if row["GroupName"]!=self.cfg["tag"]:
            raise RuntimeError("Incorrect security group")
        if any(p.get("FromPort")==22 for p in row["IpPermissions"]):
            self.ec.revoke_security_group_ingress(GroupId=sg,IpProtocol="tcp",FromPort=22,
                                                  ToPort=22,CidrIp=self.cfg["admin"])
        self.ec.modify_instance_attribute(InstanceId=self.cfg["gpu"],
            BlockDeviceMappings=[dict(DeviceName="/dev/sdf",Ebs=dict(DeleteOnTermination=True))])
        for file in ("setup","setup.pub","known_hosts"):
            (DIR/file).unlink(missing_ok=True)
        self.save(sealed=True)
        self.release_endpoint()
        self.drop_intermediates()

    def release_endpoint(self):
        if not self.cfg.get("endpoint"):
            return
        ident=self.cfg["endpoint"]
        sg=self.cfg["group"]
        state=self.ec.describe_instance_connect_endpoints(
            InstanceConnectEndpointIds=[ident])["InstanceConnectEndpoints"][0]
        self.require_tag(state)
        if state["State"] not in ("delete-in-progress","delete-complete"):
            self.ec.delete_instance_connect_endpoint(InstanceConnectEndpointId=ident)
        try:
            self.ec.revoke_security_group_ingress(GroupId=sg,IpPermissions=[dict(
                IpProtocol="tcp",FromPort=22,ToPort=22,UserIdGroupPairs=[dict(GroupId=sg)])])
        except cloud.ClientError as exc:
            if exc.response["Error"]["Code"]!="InvalidPermission.NotFound":
                raise
        self.save(endpoint=None)

    def require_tag(self, resource):
        if not self.cfg["tag"].startswith("hindi-vm-") or not any(
                tag["Key"]=="Name" and tag["Value"]==self.cfg["tag"] for tag in resource.get("Tags",[])):
            raise RuntimeError("Unexpected resource, refusing cleanup")

    def drop_volume(self, ident):
        try:
            vol=self.ec.describe_volumes(VolumeIds=[ident])["Volumes"][0]
            self.require_tag(vol)
            if vol["State"]=="available":
                self.ec.delete_volume(VolumeId=ident)
            elif vol["State"]!="deleting":
                raise RuntimeError("Volume is busy")
        except cloud.ClientError as exc:
            if exc.response["Error"]["Code"]!="InvalidVolume.NotFound":
                raise

    def drop_intermediates(self):
        if self.cfg.get("empty"):
            self.drop_volume(self.cfg["empty"])
            self.save(empty=None)
        if self.cfg.get("diskA"):
            self.drop_volume(self.cfg["diskA"])
            self.save(diskA=None)
        if self.cfg.get("copy"):
            snap = self.ec.describe_snapshots(SnapshotIds=[self.cfg["copy"]])["Snapshots"][0]
            self.require_tag(snap)
            self.ec.delete_snapshot(SnapshotId=self.cfg["copy"])
            self.save(copy=None)

    def cleanup(self):
        self.release_endpoint()
        for vol in self.cfg.get("spares",[]):
            self.drop_volume(vol)
        for name in ("gpu","builder"):
            if not self.cfg.get(name):
                continue
            try:
                item = self.instance(name)
                if item["State"]["Name"]!="terminated":
                    self.require_tag(item)
                    self.ec.terminate_instances(InstanceIds=[item["InstanceId"]])
                    self.ec.get_waiter("instance_terminated").wait(InstanceIds=[item["InstanceId"]],
                        WaiterConfig=dict(Delay=8,MaxAttempts=45))
            except cloud.ClientError as exc:
                if exc.response["Error"]["Code"]!="InvalidInstanceID.NotFound":
                    raise
        self.drop_intermediates()
        if self.cfg.get("disk"):
            self.drop_volume(self.cfg["disk"])
        if self.cfg.get("group"):
            sg = self.cfg["group"]
            for _ in range(100):
                try:
                    item = self.ec.describe_security_groups(GroupIds=[sg])["SecurityGroups"][0]
                    self.require_tag(item)
                    self.ec.delete_security_group(GroupId=sg)
                    break
                except cloud.ClientError as exc:
                    if exc.response["Error"]["Code"]=="InvalidGroup.NotFound":
                        break
                    if exc.response["Error"]["Code"]!="DependencyViolation":
                        raise
                    time.sleep(6)
            else:
                raise RuntimeError("Security group still in use")
        for file in ("code","setup","setup.pub","known_hosts"):
            (DIR/file).unlink(missing_ok=True)
        RECORD.unlink(missing_ok=True)
        print("VM, network group and disks released",flush=True)

    def watch(self):
        if self.cfg.get("keep"):
            raise RuntimeError("This VM is configured to stay running")
        while RECORD.exists() and json.loads(RECORD.read_text()).get("gpu")==self.cfg["gpu"]:
            state = self.instance("gpu")["State"]["Name"]
            if state in ("shutting-down","terminated","stopped") or time.time()>self.cfg["start"]+2700:
                self.cleanup()
                return
            time.sleep(15)


    def start_test(self, code_file, *, keep=False):
        """Launch, install and verify a fresh one-VM session."""
        import subprocess
        import urllib.request
        subnets=self.ec.describe_subnets(SubnetIds=os.environ["STUDIO_SUBNETS"].split(","))["Subnets"]
        subnet=next(x for x in subnets if x["AvailabilityZone"]==self.cfg["zone"])
        vol=self.ec.create_volume(AvailabilityZone=self.cfg["zone"], Encrypted=True, Size=65,
                VolumeType="gp3",Throughput=250,TagSpecifications=self.tags("volume"))
        self.save(disk=vol["VolumeId"], vpc=subnet["VpcId"])
        self.ec.get_waiter("volume_available").wait(VolumeIds=[vol["VolumeId"]],
            WaiterConfig=dict(Delay=2,MaxAttempts=24))
        self.launch(fresh=True, keep=keep)
        try:
            self.command("true")
        except subprocess.CalledProcessError:
            print("Opening a temporary AWS administration endpoint",flush=True)
            self.setup_connection()
        if not keep:
            self.install()
        self.deploy()
        self.tunnel()
        print("Installing models. The VM will remain billable until stopped." if keep else
              "Installing models. Keep this window open for cleanup.",flush=True)
        for _ in range(100):
            try:
                with urllib.request.urlopen(self.cfg["url"],timeout=6) as page:
                    if b"Private call code" in page.read():
                        self.seal()
                        code_file.write_text((DIR/"code").read_text())
                        print("Ready",self.cfg["url"],"Code in",code_file,flush=True)
                        return
            except OSError:
                pass
            time.sleep(8)
        raise RuntimeError("The application did not come online")

    def setup_connection(self):
        sg=self.cfg["group"]
        self.ec.authorize_security_group_ingress(GroupId=sg,IpPermissions=[dict(
            IpProtocol="tcp",FromPort=22,ToPort=22,UserIdGroupPairs=[dict(GroupId=sg)])])
        result=self.ec.create_instance_connect_endpoint(SubnetId=self.instance("gpu")["SubnetId"],
            SecurityGroupIds=[sg],PreserveClientIp=False,TagSpecifications=self.tags("instance-connect-endpoint"))
        self.save(endpoint=result["InstanceConnectEndpoint"]["InstanceConnectEndpointId"])
        for _ in range(70):
            state=self.ec.describe_instance_connect_endpoints(
                InstanceConnectEndpointIds=[self.cfg["endpoint"]])["InstanceConnectEndpoints"][0]["State"]
            if state=="create-complete":
                return
            if state!="create-in-progress":
                raise RuntimeError(state)
            time.sleep(5)
        raise TimeoutError("Admin endpoint is still starting")


if __name__=="__main__":
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action",choices=["start","build","status","launch","endpoint","deploy","tunnel","seal","watch","stop"])
    parser.add_argument("--code-file",type=Path,default=DIR/"code")
    parser.add_argument("--keep-running",action="store_true",help="Disable the idle and 45 minute shutdown for start")
    args=parser.parse_args()
    if args.keep_running and args.action!="start":
        parser.error("--keep-running is available with start only")
    if not RECORD.exists() and args.action not in ("build","start"):
        raise SystemExit("No VM registered")
    machine=Machine()
    if args.action=="start":
        if "disk" in machine.cfg or "gpu" in machine.cfg:
            raise SystemExit("A session is already registered. Check status first.")
        try:
            machine.start_test(args.code_file,keep=args.keep_running)
            if not args.keep_running:
                machine.watch()
        finally:
            if RECORD.exists() and not (args.keep_running and machine.cfg.get("gpu")):
                machine.cleanup()
    elif args.action=="status":
        print("Zone",machine.cfg["zone"])
        print("Shutdown timer", "disabled" if machine.cfg.get("keep") else "enabled")
        for key in ("gpu","builder"):
            if key in machine.cfg:
                print(key,machine.instance(key)["State"]["Name"])
        if machine.cfg.get("url"):
            print(machine.cfg["url"])
    else:
        fn={"build":machine.build,"launch":machine.launch,"endpoint":machine.setup_connection,
            "deploy":machine.deploy,"tunnel":machine.tunnel,"seal":machine.seal,"watch":machine.watch,
            "stop":machine.cleanup}[args.action]
        fn()
