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
http = None


def transfer(name, data=None):
    for attempt in range(3):
        try:
            if http is not None:
                with http.request("GET" if data is None else "PUT", URLS[name],
                                  data=data, timeout=8, allow_redirects=False) as r:
                    if r.status_code == 404:
                        return b""
                    if r.status_code != 200:
                        raise OSError("Worker transfer failed")
                    return r.content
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
    global http
    import requests
    from pro_live import ProLive
    from render import load_engine, render

    http = requests.Session()
    engine, seconds = load_engine()
    live = ProLive(engine)
    status("ready", load_seconds=seconds)
    last = None
    deadline = time.monotonic() + 480
    while time.monotonic() < deadline:
        data = transfer("request")
        if not data:
            time.sleep(0.035 if live.active else 0.6)
            continue
        job = json.loads(data)
        if job.get("stop"):
            break
        if job["id"] == last:
            time.sleep(0.035 if live.active else 0.6)
            continue
        last = job["id"]
        if "op" in job:
            try:
                if job["op"] == "open":
                    status("streaming", id=last, **live.setup(job))
                elif job["op"] == "chunk":
                    transfer("movie", last.encode("ascii") + live.chunk(job))
                elif job["op"] == "close":
                    live.close()
                    status("ready", id=last)
                else:
                    raise ValueError("Unknown operation")
            except Exception as exc:
                traceback.print_exc()
                live.close()
                status("error", id=last, reason=type(exc).__name__)
                if job["op"] == "chunk":
                    transfer("movie", last.encode("ascii"))
            deadline = time.monotonic() + 480
            continue

        def progress(block, total):
            status("rendering", id=last, block=block, total=total)

        source, portrait, output = Path("speech.wav"), Path("face.png"), Path("reply.mp4")
        try:
            live.close()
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
