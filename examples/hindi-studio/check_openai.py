"""Offline end-to-end test of the VM socket switch, real Pipecat and simulated provider streams."""
import asyncio
import base64
import contextlib
import json
from pathlib import Path
import secrets
import sys
import tempfile
from unittest.mock import patch

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestServer

sys.path.insert(0, str(Path(__file__).resolve().parent / "hosted"))
from private import openai_brain as backend
from private.local import LocalCall
import speech


class Transport:
    duplex = True

    def __init__(self):
        self.events = []
        self.messages = asyncio.Queue()

    def emit(self, **data):
        self.events.append(data)

    async def send_json(self, data):
        self.emit(**data)
        if data["type"]=="ready":
            await self.messages.put({"text":json.dumps(dict(type="text",text="आपका नाम क्या है?"))})
        if data["type"] in ("complete","turn_error"):
            await self.messages.put({"text":json.dumps(dict(type="end"))})

    async def receive(self):
        return {"type":"websocket.receive", **await self.messages.get()}


class Avatar:
    def __init__(self):
        self.data = bytearray()

    async def send_audio(self, data, sample_rate):
        assert sample_rate == 24000
        self.data.extend(data)

    async def interrupt(self):
        self.data.clear()

    async def end_turn(self):
        pass


async def test():
    key, voice_key = secrets.token_urlsafe(30), secrets.token_urlsafe(30)
    completions, phrases = [], []
    audio = b"\x00\x05"*900

    async def gpt(req):
        if req.headers.get("Authorization")!="Bearer "+key:
            return web.Response(status=401)
        body = await req.json()
        assert body["store"] is False and body["model"]=="gpt-4.1-mini" and body["stream"]
        assert voice_key not in str(body)
        messages = body["messages"]
        completions.append(messages)
        if len(messages)>1:
            assert "आशा" in messages[0]["content"] and messages[-1]["content"]=="आपका नाम क्या है?"
        parts = ["OK"] if len(messages)==1 else ["मेरा ना","म आ","शा है","।"]
        res = web.StreamResponse(headers={"Content-Type":"text/event-stream"})
        await res.prepare(req)
        for part in parts:
            item = dict(choices=[dict(delta=dict(content=part))])
            await res.write(("data: "+json.dumps(item,ensure_ascii=False)+"\n\n").encode())
        await res.write(b"data: [DONE]\n\n")
        return res

    async def sonic(req):
        assert req.headers["Authorization"]=="Bearer "+voice_key
        body = await req.json()
        assert body["voice"]=="hindi-test" and body["model_id"]=="sonic-3.6"
        phrases.append(body["transcript"])
        return web.Response(text='data: {"data":"'+base64.b64encode(audio).decode()+'"}\n\ndata: {"done":true}\n\n')

    app = web.Application()
    app.router.add_post("/v1/chat/completions",gpt)
    app.router.add_post("/tts/sse",sonic)
    with tempfile.TemporaryDirectory() as work, contextlib.chdir(work):
        Path("app").mkdir()
        Path("app/room.source.html").write_text("const openAI=false;")
        async with TestServer(app) as srv, aiohttp.ClientSession() as http:
            service = backend.Service(http)
            base = str(srv.make_url("/")).rstrip("/")
            with patch.object(backend,"URL",base+"/v1/chat/completions"), patch.object(speech,"API",base):
                async with await asyncio.start_unix_server(lambda r,w:w.close(),backend.ACTIVE), \
                           await asyncio.start_unix_server(service.answer,backend.GPT):
                    old = backend.ACTIVE.stat().st_ino
                    try:
                        await service.configure(dict(action="activate",key="invalid-test-key-example"))
                        raise AssertionError("Invalid key was accepted")
                    except RuntimeError as e:
                        assert "401" in str(e)
                    assert backend.ACTIVE.stat().st_ino==old
                    result = await service.configure(dict(action="activate",key=key))
                    assert result["model"]=="gpt-4.1-mini" and backend.ACTIVE.is_symlink()
                    assert "true" in Path("room-live.html").read_text()
                    transport, avatar = Transport(), Avatar()
                    call = LocalCall.__new__(LocalCall)
                    call.voice = object()
                    call.saved = (voice_key,"hindi-test")
                    opts = dict(face="asha",mic=False,provider="cartesia",useSaved=True)
                    await asyncio.wait_for(call(transport,avatar,opts,lambda:True),8)
                    assert len(completions)==2 and phrases==["मेरा नाम आशा है।"], phrases
                    assert bytes(avatar.data)==audio and service.calls==1 and not service.failures
                    assert not any(k in str(transport.events) for k in (key, voice_key))
                    await service.configure(dict(action="forget"))
                    assert service.key is None and backend.ACTIVE.stat().st_ino==old
                    assert "false" in Path("room-live.html").read_text()
    print("PASS · VM switch, invalid key, Pipecat, simulated GPT streaming to Sonic, PCM and removal")


if __name__=="__main__":
    asyncio.run(test())
