"""Stream GPT replies into the VM's existing Pipecat text socket. No public listener."""
import asyncio
import contextlib
import json
import os
from pathlib import Path
import signal
import sys
import time

import aiohttp

URL = "https://api.openai.com/v1/chat/completions"
MODEL = "gpt-4.1-mini"
ACTIVE = Path("brain.sock")
LOCAL = Path("qwen.sock")
GPT = Path("gpt.sock")
CONTROL = Path("gpt-config.sock")


async def generate(http, key, messages):
    body = dict(model=MODEL, messages=messages, stream=True, store=False,
                temperature=0.3, max_completion_tokens=96)
    headers = {"Authorization": "Bearer " + key}
    async with http.post(URL, headers=headers, json=body, allow_redirects=False) as response:
        if response.status != 200:
            raise RuntimeError(f"OpenAI returned HTTP {response.status}. Check the project key and credits.")
        async for line in response.content:
            if not line.startswith(b"data:"):
                continue
            raw = line[5:].strip()
            if raw == b"[DONE]":
                return
            event = json.loads(raw)
            if "error" in event:
                raise RuntimeError("OpenAI streaming failed.")
            for choice in event.get("choices", []):
                text = choice.get("delta", {}).get("content")
                if text:
                    yield text
        raise RuntimeError("OpenAI stream ended early.")


def route(enabled):
    # Switch only future connections. Existing calls never lose their sockets.
    link = Path("brain.next")
    link.unlink(missing_ok=True)
    if enabled and not ACTIVE.is_symlink():
        if not ACTIVE.is_socket() or not GPT.is_socket():
            raise RuntimeError("The model socket is unavailable.")
        LOCAL.unlink(missing_ok=True)
        os.link(ACTIVE, LOCAL)
        link.symlink_to(GPT)
        link.replace(ACTIVE)
    elif not enabled and ACTIVE.is_symlink() and ACTIVE.readlink() == GPT:
        LOCAL.replace(ACTIVE)
    # The existing web process rereads this template for each authenticated login.
    template = Path("app/room.source.html")
    if template.exists():
        text = template.read_text()
        if enabled:
            text = text.replace("const openAI=false;", "const openAI=true;")
        tmp = Path("room-live.tmp")
        tmp.write_text(text)
        tmp.replace("room-live.html")


class Service:
    def __init__(self, http):
        self.http = http
        self.key = None
        self.calls = self.failures = 0
        self.first_ms = None
        self.lock = asyncio.Lock()

    async def configure(self, req):
        async with self.lock:
            action = req["action"]
            if action == "activate":
                key = req.get("key")
                if (not isinstance(key, str) or not 16 <= len(key) <= 512
                        or not key.isascii() or not key.isprintable() or " " in key):
                    raise RuntimeError("Invalid key format.")
                # Keep the previous model and credentials if validation fails.
                check = [dict(role="user",content="Reply with only the word OK.")]
                result = "".join([s async for s in generate(self.http,key,check)])
                if not result.strip():
                    raise RuntimeError("OpenAI returned no text.")
                route(True)
                self.key = key
                self.calls = self.failures = 0
                self.first_ms = None
            elif action == "forget":
                route(False)
                self.key = None
            elif action != "status":
                raise RuntimeError("Unrecognized operation.")
            return dict(ok=True, model=MODEL if self.key else "Qwen", calls=self.calls,
                        failures=self.failures, first_ms=self.first_ms)

    async def control(self, reader, writer):
        try:
            req = json.loads(await asyncio.wait_for(reader.readline(),5))
            result = await self.configure(req)
        except RuntimeError as exc:
            result = dict(ok=False, reason=str(exc))
        except Exception:
            result = dict(ok=False, reason="Unable to reach the model service.")
        writer.write(json.dumps(result).encode()+b"\n")
        await writer.drain()
        writer.close()

    async def answer(self, reader, writer):
        try:
            key = self.key
            if not key:
                return
            messages = json.loads(await asyncio.wait_for(reader.readline(),3))
            start = time.monotonic()
            first = True
            pending = ""
            async with contextlib.aclosing(generate(self.http,key,messages)) as stream:
                async for delta in stream:
                    if reader.at_eof():
                        return  # Pipecat discarded an interrupted or speculative turn.
                    if first:
                        self.first_ms = round((time.monotonic()-start)*1000)
                        self.calls += 1
                        first = False
                    pending += delta
                    # Preserve Hindi combining characters and word boundaries.
                    boundary = len(pending) if pending.endswith(("।","!","?")) else pending.rfind(" ")+1
                    if boundary:
                        writer.write(json.dumps(pending[:boundary]).encode()+b"\n")
                        await writer.drain()
                        pending = pending[boundary:]
                if pending:
                    writer.write(json.dumps(pending).encode()+b"\n")
                    await writer.drain()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            self.failures += 1
            # Never replace a failed GPT reply with a silent Qwen fallback.
            if not writer.is_closing():
                writer.write(b'null\n')
        finally:
            writer.close()


async def run():
    os.umask(0o077)
    route(False)
    for path in (GPT,CONTROL):
        path.unlink(missing_ok=True)
    stop = asyncio.Event()
    for sig in (signal.SIGTERM,signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(sig,stop.set)
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=12,connect=4),
                                     connector=aiohttp.TCPConnector(keepalive_timeout=75)) as http:
        service = Service(http)
        async with await asyncio.start_unix_server(service.answer,GPT,limit=90000), \
                   await asyncio.start_unix_server(service.control,CONTROL,limit=2048):
            try:
                await stop.wait()
            finally:
                route(False)


async def control():
    reader,writer = await asyncio.open_unix_connection(str(CONTROL))
    try:
        writer.write(sys.stdin.buffer.readline(2048))
        await writer.drain()
        result = json.loads(await asyncio.wait_for(reader.readline(),18))
        print(json.dumps(result))
    finally:
        writer.close()
        await writer.wait_closed()


if __name__ == "__main__":
    os.chdir("/run/hindi")
    asyncio.run(control() if sys.argv[1:]==["control"] else run())
