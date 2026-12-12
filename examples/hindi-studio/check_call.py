"""Offline live-call regression test with real Pipecat and mock provider endpoints."""

import asyncio
import base64
import contextlib
import json
import os
import secrets
import struct
import tempfile
from pathlib import Path
from unittest.mock import patch

import httpx
import uvicorn
import websockets
from aiohttp import web
from aiohttp.test_utils import TestServer


class Nova:
    def __init__(self):
        self.questions = []

    def converse_stream(self, *, messages, **kwargs):
        question = messages[-1]["content"][0]["text"]
        self.questions.append(question)
        text = {"नाम क्या है?": "मैं आशा हूँ।", "फिर से": "मेरा नाम आशा है।"}.get(question, "गलत।")
        return {"stream": iter_reply(text)}

    def close(self):
        pass


def iter_reply(text):
    yield {"contentBlockDelta": {"delta": {"text": text}}}


async def check(home):
    os.environ["STUDIO_HOME"] = str(home)
    os.environ.pop("STUDIO_VOICE_FILE", None)
    import server
    import conversation
    import speech
    import numpy as np
    from gpu.pro_live import encode
    from pro_session import LIVE_BLOCK, LIVE_SIZE, ProSession, pictures

    assert conversation.question_key("यह क्या है?") == conversation.question_key("यह क्या")
    assert conversation.question_key("क्या यह सही है?") != conversation.question_key("क्या यह गलत है?")
    output = []

    class Socket:
        async def send_bytes(self, data):
            output.append(data)

    pattern = np.zeros((LIVE_BLOCK, LIVE_SIZE, LIVE_SIZE, 3), dtype=np.uint8)
    pattern[:, :, 256:] = 210
    video = encode(pattern, 7)
    for planar in (True, False):
        output.clear()
        pro = ProSession(Socket(), server.gpu, planar)
        pro.fps = 7
        pro.size = 2 * round(LIVE_BLOCK * 24000 / pro.fps)
        frames = pictures(video, planar)
        assert len(frames) == 16 and LIVE_SIZE == 512
        assert frames[0][0] < 32 and frames[0][-1 if not planar else 511] > 180
        with patch.object(pro, "exchange", return_value=frames):
            await pro.send_audio(bytes(2400), 24000)
            assert not output
            await pro.interrupt()
            pcm = b"\x01" * (pro.size + 6000)
            await pro.send_audio(pcm, 24000)
            assert len(output) == 4
            await pro.end_turn()
            assert len(output) == 5
            received = bytearray()
            for packet in output:
                width, fps, size = struct.unpack_from("<HHI", packet)
                assert width == 512 and fps == 7
                assert len(packet) == 8 + size + width**2 * (6 if planar else 16)
                received.extend(packet[8:8+size])
            assert received == pcm
    print("PASS · 512px H.264 decode, I420 and RGBA playback packets, PCM alignment and interruption")

    key, password = secrets.token_urlsafe(30), secrets.token_urlsafe(20)
    unlock = server.vault.register("test", password)
    server.vault.set_voice(unlock, key, "hi-test")
    nova = Nova()
    requests = []
    started = asyncio.Event()
    audio = b"\x00\x05" * 960

    async def ink(req):
        assert req.headers["X-API-Key"] == key
        assert req.query.get("model") == "ink-2" and req.query.get("sample_rate") == "16000"
        ws = web.WebSocketResponse()
        await ws.prepare(req)
        await ws.send_json({"type": "connected"})
        async for packet in ws:
            assert packet.data == bytes(640)
            await ws.send_json({"type": "turn.start"})
            await ws.send_json({"type": "turn.eager_end", "transcript": "यह अधूरा है"})
            await ws.send_json({"type": "turn.resume"})
            await ws.send_json({"type": "turn.update", "transcript": "नाम क्या"})
            await ws.send_json({"type": "turn.end", "transcript": "नाम क्या है?"})
        return ws

    async def sonic(req):
        assert req.headers["Authorization"] == "Bearer " + key
        data = await req.json()
        assert data["language"] == "hi" and data["voice"] == "hi-test"
        requests.append(data["transcript"])
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(req)
        event = dict(type="chunk", data=base64.b64encode(audio).decode())
        await response.write(("data: " + json.dumps(event) + "\n\n").encode())
        if len(requests) == 1:
            started.set()
            await asyncio.sleep(0.25)
        with contextlib.suppress(ConnectionResetError):
            await response.write(b'data: {"done":true}\n\n')
        return response

    stub = web.Application()
    stub.router.add_get("/ink", ink)
    stub.router.add_post("/tts/sse", sonic)
    async with TestServer(stub) as providers:
        config = uvicorn.Config(server.app, host="127.0.0.1", port=0, access_log=False,
                                log_level="warning")
        instance = uvicorn.Server(config)
        task = asyncio.create_task(instance.serve())
        while not instance.started:
            await asyncio.sleep(0.05)
        port = instance.servers[0].sockets[0].getsockname()[1]
        origin = f"http://127.0.0.1:{port}"
        url = f"ws://127.0.0.1:{port}/api/live"
        try:
            with (patch.object(server, "ORIGIN", origin),
                  patch.object(conversation, "bedrock_client", return_value=nova),
                  patch.object(conversation, "STT_URL", str(providers.make_url("/ink"))),
                  patch.object(speech, "API", str(providers.make_url("/")).rstrip("/"))):
                async with httpx.AsyncClient(base_url=origin, headers={"Origin": origin, "X-Studio": "1"}) as client:
                    response = await client.post("/api/account/login",
                                                 json={"username": "test", "password": password})
                    cookie = {"Cookie": "studio=" + response.cookies["studio"]}
                for site, headers in ((origin, {}), ("http://example.com", cookie)):
                    try:
                        async with websockets.connect(url, origin=site, additional_headers=headers, proxy=None):
                            raise AssertionError("Unauthenticated socket accepted")
                    except websockets.exceptions.InvalidStatus:
                        pass
                async with websockets.connect(url, origin=origin, additional_headers=cookie, proxy=None) as ws:
                    async def until(kind):
                        while True:
                            item = await asyncio.wait_for(ws.recv(), 6)
                            if isinstance(item, bytes):
                                assert kind == "audio" and item == audio
                                return
                            assert key not in item
                            evt = json.loads(item)
                            assert evt["type"] not in ("error", "turn_error"), evt["type"]
                            if evt["type"] == kind:
                                return evt

                    await ws.send(json.dumps(dict(face="asha", provider="cartesia", mic=True, video=False)))
                    await until("ready")
                    await ws.send(bytes(640))
                    assert (await until("question"))["text"] == "नाम क्या है?"
                    await until("audio")
                    assert started.is_set()
                    await ws.send(json.dumps({"type":"interrupt"}))
                    await until("interrupt")
                    await ws.send(json.dumps({"type":"text", "text":"फिर से"}))
                    await until("audio")
                    await until("complete")
                    assert requests == ["मैं आशा हूँ।", "मेरा नाम आशा है।"]
                    await ws.send(json.dumps({"type":"end"}))
                    await ws.wait_closed()
                print("PASS · WebSocket authentication, simulated Ink and Sonic, Pipecat PCM,"
                      " resumed speech, interruption, follow-up and hangup")
        finally:
            instance.should_exit = True
            await task


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        asyncio.run(check(Path(tmp)))
