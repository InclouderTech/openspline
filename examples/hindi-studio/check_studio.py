"""Run with python check_studio.py. No AWS, Cartesia or microphone needed."""

import asyncio
import io
import os
import secrets
import tarfile
import tempfile
import wave
from pathlib import Path
from unittest.mock import patch

import httpx
from aiohttp import web
from aiohttp.test_utils import TestServer

import cloud
import speech
from vault import Vault


async def check(home):
    os.environ["STUDIO_HOME"] = str(home)
    os.environ.pop("STUDIO_VOICE_FILE", None)
    os.environ.pop("CARTESIA_API_KEY", None)
    os.environ.pop("CARTESIA_VOICE_ID", None)
    import server

    password = secrets.token_urlsafe(24)
    secret = secrets.token_urlsafe(32)
    auth = dict(username="local", password=password)
    messages = []
    pcm = bytes([16, 0, 240, 255]) * 2700

    async def fake(req):
        assert req.headers["Authorization"] == f"Bearer {secret}"
        assert req.headers["Cartesia-Version"] == speech.VERSION
        if req.path == "/voices":
            assert req.query["language"] == "hi"
            return web.json_response({"data": [
                {"id": "not-native", "accents": []},
                {"id": "native-hindi", "accents": [{"locale": "hi-IN", "is_native": True}]}]})
        body = await req.json()
        messages.append(body)
        assert body["voice"] == "native-hindi" and body["language"] == "hi"
        assert body["output_format"]["encoding"] == "pcm_s16le"
        assert body["model_id"] == "sonic-3.6"
        if body["transcript"] == "fail":
            return web.Response(status=401, text=secret)
        return web.Response(body=pcm)

    api = web.Application()
    api.router.add_get("/voices", fake)
    api.router.add_post("/tts/bytes", fake)
    async with TestServer(api) as stub, httpx.AsyncClient(
            transport=httpx.ASGITransport(app=server.app), base_url=server.ORIGIN,
            headers={"Origin": server.ORIGIN, "X-Studio": "1"}) as c:
        assert (await c.get("/api/state")).json()["setup"]
        assert (await c.post("/api/voice", json={})).status_code == 401
        assert (await c.post("/api/worker/start", json={})).status_code == 401
        assert (await c.post("/api/account/register", json=auth,
                             headers={"Origin": "https://example.com"})).status_code == 403
        assert (await c.post("/api/account/register", json=dict(auth, password="123"))).status_code == 422
        assert (await c.post("/api/account/register", json=auth)).status_code == 200
        assert (await c.post("/api/account/register", json=auth)).status_code == 401
        assert (await c.post("/api/voice", json={"secret": secret})).status_code == 200
        assert (await c.post("/api/logout", json={})).status_code == 200
        server.vault = Vault(home)
        for data in (secret, password):
            assert data.encode() not in server.vault.path.read_bytes()
        assert (await c.post("/api/voice", json={"remove": True})).status_code == 401
        bad = dict(auth, password=password + "x")
        assert (await c.post("/api/account/login", json=bad)).status_code == 401
        assert (await c.post("/api/account/login", json=auth)).status_code == 200
        state = await c.get("/api/state")
        assert state.json()["saved"] and secret not in state.text
        with patch.object(speech, "API", str(stub.make_url("/")).rstrip("/")):
            result = await c.post("/api/speak", json={"text": "नमस्ते", "audio_only": True})
            assert result.status_code == 200 and messages[0]["transcript"] == "नमस्ते"
            with wave.open(io.BytesIO(result.content)) as stream:
                assert stream.getframerate() == 24000 and stream.readframes(100000) == pcm
            result = await c.post("/api/speak", json={"text": "fail", "audio_only": True})
            assert result.status_code == 502 and secret not in result.text
        assert (await c.post("/api/voice", json={"remove": True})).status_code == 200
        assert not (await c.get("/api/state")).json()["saved"]
        assert (await c.post("/api/speak", json={"text": "test", "audio_only": True})).status_code == 400
        assert (await c.post("/api/speak", json={"text": "test"})).status_code == 409
        with tarfile.open(fileobj=io.BytesIO(cloud.package({})), mode="r:gz") as tar:
            assert "gpu/render.py" in tar.getnames()
            assert "gpu/pro_live.py" in tar.getnames()
            assert "requirements/cu128.txt" in tar.getnames()
            assert all(not name.endswith((".env", ".csv", ".sqlite3", "vault.py")) for name in tar.getnames())
        print("PASS · single owner, origin checks, session, encrypted key persistence/removal,"
              " simulated Hindi Cartesia requests, Pipecat audio, failure handling, GPU archive")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        asyncio.run(check(Path(folder)))
