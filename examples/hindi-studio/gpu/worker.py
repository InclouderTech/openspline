"""One private, expiring GPU worker. Only receives media and generation options."""

import base64
import json
import sys
import time
import traceback
import urllib.error
import urllib.request
from pathlib import Path

URLS = json.loads(Path("endpoints.json").read_text())


def transfer(name, data=None):
    for attempt in range(3):
        try:
            request = urllib.request.Request(
                URLS[name], data=data, method="GET" if data is None else "PUT"
            )
            with urllib.request.urlopen(request, timeout=40) as response:
                return response.read()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return b""
            if e.code < 500:
                raise
        except OSError:
            pass
        time.sleep(2**attempt)
    raise TimeoutError(name)


def status(stage, **data):
    transfer("status", json.dumps(dict(stage=stage, **data)).encode())


def run():
    from render import load_engine, render

    engine, seconds = load_engine()
    status("ready", load_seconds=seconds)
    last = None
    deadline = time.monotonic() + 480
    while time.monotonic() < deadline:
        data = transfer("request")
        if not data:
            time.sleep(2)
            continue
        job = json.loads(data)
        if job.get("stop"):
            break
        if job["id"] == last:
            time.sleep(2)
            continue
        last = job["id"]

        def progress(block, total):
            status("rendering", id=last, block=block, total=total)

        source, portrait, output = Path("speech.wav"), Path("face.png"), Path("reply.mp4")
        try:
            status("rendering", id=last, block=0, total=0)
            source.write_bytes(base64.b64decode(job["audio"], validate=True))
            portrait.write_bytes(base64.b64decode(job["face"], validate=True))
            result = render(engine, portrait, source, output, job["size"], job["seed"], progress)
            transfer("movie", output.read_bytes())
            status("complete", id=last, metrics=dict(result, load_seconds=seconds))
        except Exception as exc:
            traceback.print_exc()
            status("error", id=last, reason=type(exc).__name__)
        finally:
            for file in (source, portrait, output):
                file.unlink(missing_ok=True)
        deadline = time.monotonic() + 480
    status("off")


if __name__ == "__main__":
    if len(sys.argv) > 1:
        status(sys.argv[1])
    else:
        run()
