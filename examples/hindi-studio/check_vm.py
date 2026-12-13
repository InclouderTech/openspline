"""Check the browser contract without model downloads, cloud access or microphone use."""
import asyncio
import hashlib
import os
from pathlib import Path
import secrets
import shutil
import sys
import tempfile
import time
import types
from unittest.mock import patch

from aiohttp import DummyCookieJar
from aiohttp.test_utils import TestClient, TestServer

BASE = Path(__file__).resolve().parent


async def test():
    code = secrets.token_hex(7)

    async def serve(offer, local, public, cfg, put, handler):
        assert offer["face"]=="maya" and cfg["port"]==41533 and public=="192.0.2.42"
        await put("answer",dict(id=offer["id"],sdp="test-answer"))

    original = Path.cwd()
    with tempfile.TemporaryDirectory() as folder:
        os.chdir(folder)
        try:
            root = Path(folder)
            sys.path.insert(0, str(BASE/"hosted"))
            for name in ("web.py","login.html"):
                shutil.copy(BASE/"private"/name,root/name)
            shutil.copy(BASE/"hosted/room.html",root/"room.html")
            (root/"access.sha256").write_text(hashlib.sha256(code.encode()).hexdigest())
            (root/"asha.png").write_bytes(b"portrait")
            settings = dict(ROOM_EXPIRES=str(int(time.time()+100)),BIND_IP="10.0.0.4",ADVERTISE_IP="192.0.2.42")
            with patch.dict(sys.modules,local=types.SimpleNamespace(LocalCall=types.SimpleNamespace),
                            session=types.SimpleNamespace(serve=serve)),patch.dict(os.environ,settings):
                import runpy
                app = runpy.run_path(str(root/"web.py"))["App"]()
            async with TestClient(TestServer(app.routes),cookie_jar=DummyCookieJar()) as client:
                site = str(client.make_url("/")).replace("http://","https://").rstrip("/")
                headers = dict(Origin=site)
                index = await client.get("/")
                assert "Private call code" in await index.text()
                assert (await client.get("/asha.png")).status==401
                assert (await client.put("/call",headers=headers,json={})).status==401
                assert (await client.post("/forget",headers=headers,json={})).status==401
                assert (await client.post("/login",json={"code":code})).status==403
                assert (await client.post("/login",headers=headers,json={"code":"wrong"})).status==401
                result = await client.post("/login",headers=headers,json={"code":code})
                cookie = result.cookies["__Host-hindi"]
                assert cookie["secure"] and cookie["httponly"] and cookie["samesite"]=="Strict"
                headers["Cookie"]="__Host-hindi="+cookie.value
                index = await client.get("/",headers=headers)
                text = await index.text()
                assert "Start live call" in text and '"onVm": true' in text and code not in text
                assert "Cartesia · Sonic" in text and '"voiceSaved": false' in text
                app.local.saved = (secrets.token_hex(26), "voice-test")
                text = await (await client.get("/",headers=headers)).text()
                assert '"voiceSaved": true' in text and app.local.saved[0] not in text
                assert (await client.post("/forget",headers=headers,json={})).status==200
                assert app.local.saved is None
                assert "no-store" in index.headers["Cache-Control"]
                assert (await (await client.get("/asha.png",headers=headers)).read())==b"portrait"
                assert (await client.put("/call",headers=headers,json={})).status==400
                offer = dict(face="maya", model="fast",id=secrets.token_hex(16),sdp="test")
                response = await client.put("/call",headers=headers,json=offer)
                assert await response.json()=={"sdp":"test-answer","id":offer["id"]}
        finally:
            os.chdir(original)
    print("PASS · VM sign-in, private assets, session cookie, origin checks and direct SDP exchange")


if __name__=="__main__":
    asyncio.run(test())
