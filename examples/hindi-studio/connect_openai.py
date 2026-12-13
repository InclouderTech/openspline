"""Interactive local operator command. The key travels only over pinned SSH."""
import argparse
import asyncio
import getpass
import json
import subprocess
import sys

from deploy_private import DIR, Machine


def connect(machine, action, key="", *, benchmark=False):
    # Reuse an open maintenance endpoint, or create one only for this operation.
    if not (machine.cfg.get("sealed") and machine.cfg.get("keep")):
        raise RuntimeError("This tool expects a running, sealed persistent VM.")
    if machine.instance("gpu")["State"]["Name"] != "running":
        raise RuntimeError("The VM is offline.")
    owned = not machine.cfg.get("endpoint")
    if owned and any((DIR/name).exists() for name in ("setup", "setup.pub", "known_hosts")):
        raise RuntimeError("Another maintenance task is in progress.")
    try:
        if owned:
            print("Opening the temporary AWS maintenance connection. This can take a few minutes.", flush=True)
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(DIR/"setup")],check=True)
            machine.setup_connection()
            machine.trust()
        cmd = ("cd /tmp && sudo -u hindi /opt/hindi/.voice/bin/python "
               "/opt/hindi/app/openai_brain.py control")
        data = json.dumps(dict(action=action, key=key)).encode()+b"\n"
        result = json.loads(machine.command(cmd, data))
        if not result.get("ok"):
            raise RuntimeError("Model setup failed. " + result.get("reason", "Check API access."))
        if benchmark:
            print("OpenAI answered the test. Starting a Hindi call with the saved Cartesia voice.", flush=True)
            from probe_vm import test
            try:
                timings = asyncio.run(test("asha", DIR, "fast", gpt_cartesia=True))
                status = json.loads(machine.command(cmd, b'{"action":"status"}\n'))
                if status["model"]!="gpt-4.1-mini" or status["calls"]<len(timings):
                    raise RuntimeError("Model activity was not confirmed.")
                print("Confirmed GPT-4.1 mini responses:",status["calls"],"errors:",status["failures"])
                print("Last model time to first token (ms):",status["first_ms"])
                report = dict(model=status["model"],timings_ms=timings,failures=status["failures"])
                (DIR/"latest-benchmark.json").write_text(json.dumps(report))
            except Exception as exc:
                print("Model connected. Call benchmark incomplete ("+type(exc).__name__+").")
                print("End other calls, check the saved Cartesia voice and run probe_vm.py --gpt-cartesia.")
        return result
    finally:
        if owned:
            machine.release_endpoint()
            for name in ("setup", "setup.pub", "known_hosts"):
                (DIR/name).unlink(missing_ok=True)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("action", choices=["activate", "status", "forget"], nargs="?", default="activate")
    p.add_argument("--benchmark",action="store_true",help="Test three prerecorded Hindi prompts after connecting")
    args = p.parse_args()
    if args.benchmark and args.action!="activate":
        p.error("Benchmark is only supported during activation.")
    key = ""
    if args.action == "activate":
        if not sys.stdin.isatty():
            raise SystemExit("Run this from an interactive terminal.")
        print("Connect GPT-4.1 mini to the running Hindi Studio VM.")
        print("The key stays in server memory. Every caller with the code can use it.")
        print("Partial transcripts and recent dialogue will go to OpenAI.")
        print("This runs a short paid validation. Press Ctrl+C to cancel.")
        if args.benchmark:
            print("Then Asha will answer three test questions using OpenAI and Cartesia credits.")
        key = getpass.getpass("OpenAI API key (hidden): ").strip()
        if not 16 <= len(key) <= 512 or not key.isascii() or not key.isprintable() or " " in key:
            raise SystemExit("Invalid key format. No credentials sent.")
    try:
        result = connect(Machine(),args.action,key,benchmark=args.benchmark)
    except subprocess.CalledProcessError:
        raise SystemExit("Could not reach the model service. Retry when VM maintenance finishes.") from None
    except RuntimeError as exc:
        raise SystemExit(str(exc)) from None
    print("Selected model:",result["model"])
    if args.action == "activate":
        print("OpenAI answered the test. Refresh your call page and use Cartesia - saved.")


if __name__=="__main__":
    main()
