"""Loopback WebSocket transport and resource lifecycle for the live call page."""

import asyncio
import contextlib
import os
import time
from pathlib import Path

import aiohttp
from fastapi import WebSocketDisconnect
from openspline import Openspline
from openspline.config import OpensplineConfig

import conversation
import speech
import aws_speech
from pro_session import pro_video

HERE = Path(__file__).resolve().parent
GPU_URL = "http://127.0.0.1:7863"
call_lock = asyncio.Lock()


@contextlib.asynccontextmanager
async def local_video(ws, portrait):
    root = Path(os.getenv("STUDIO_OPEN_SPLINE", Path.home() / ".local/share/openspline"))
    python = root / ".venv/bin/python"
    if not python.is_file():
        raise speech.VoiceError("Install OpenSpline Lite first, or use a voice call.")
    await ws.send_json({"type": "loading", "text": "Loading the local GPU…"})
    env = {k: os.environ[k] for k in ("HOME", "PATH", "LD_LIBRARY_PATH", "LANG", "CUDA_HOME")
           if k in os.environ}
    env["OPENSPLINE_QUALITY"] = "low"
    worker = await asyncio.create_subprocess_exec(
        str(python), "-u", str(HERE / "video_worker.py"), "--host", "127.0.0.1",
        "--port", "7863", cwd=root, env=env, stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
    try:
        deadline = time.monotonic() + 125
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=2)) as http:
            while time.monotonic() < deadline:
                if worker.returncode is not None:
                    raise speech.VoiceError("Local GPU failed to start. Close other GPU tasks or use voice only.")
                try:
                    async with http.get(GPU_URL + "/readyz") as r:
                        if r.status == 200 and (await r.json())["workers"][0]["ready"]:
                            break
                except (aiohttp.ClientError, asyncio.TimeoutError):
                    pass
                await asyncio.sleep(0.35)
            else:
                raise speech.VoiceError("GPU startup timed out. Try voice only.")
        client = Openspline(config=OpensplineConfig(url=GPU_URL, api_key=None))
        avatar = client.avatar(portrait, quality="low")
        try:
            await avatar.__aenter__()
            await ws.send_json({"type": "viewer", "session": dict(
                id=avatar.session["id"], token=avatar.session["token"], url=GPU_URL)})
            await avatar.wait_for_viewer(timeout=35)
            yield avatar
        finally:
            await avatar.close()
    finally:
        if worker.returncode is None:
            worker.terminate()
            try:
                await asyncio.wait_for(worker.wait(), 12)
            except asyncio.TimeoutError:
                worker.kill()
                await worker.wait()


async def run(ws, opts, portraits, key, voice, allowed, gpu):
    face, provider = opts.get("face"), opts.get("provider")
    mic, video = opts.get("mic") is True, opts.get("video") is True
    if face not in portraits or provider not in ("cartesia", "preview", "aws"):
        raise speech.VoiceError("Choose an avatar and voice.")
    if provider == "cartesia" and not key:
        raise speech.VoiceError("Save a Cartesia key under Voice settings.")
    if mic and provider == "preview":
        raise speech.VoiceError("Choose Cartesia or AWS for microphone calls.")
    async with contextlib.AsyncExitStack() as stack:
        await ws.send_json({"type": "loading", "text": "Connecting Pipecat…"})
        if opts.get("pro") is True:
            if opts.get("pixels") != 1:
                raise speech.VoiceError("Refresh this page to use the sharper AWS Pro player.")
            avatar = await stack.enter_async_context(
                pro_video(ws, gpu, portraits[face], planar=opts.get("i420") is True))
        else:
            avatar = await stack.enter_async_context(local_video(ws, portraits[face])) if video else None
        model = await asyncio.to_thread(conversation.bedrock_client)
        stack.callback(model.close)
        stt = http = voice_id = polly = None
        if provider == "aws":
            polly = await asyncio.to_thread(aws_speech.polly_client)
            stack.callback(polly.close)
            if mic:
                stt = await asyncio.wait_for(aws_speech.Transcribe.open(), timeout=12)
                stack.push_async_callback(stt.close)
        if provider == "cartesia":
            http = await stack.enter_async_context(aiohttp.ClientSession(
                headers={"Cartesia-Version": speech.VERSION, "Authorization": "Bearer " + key},
                timeout=aiohttp.ClientTimeout(total=25, connect=8)))
            voice_id = await speech.choose_voice(http, voice)
            if mic:
                stt_client = await stack.enter_async_context(aiohttp.ClientSession(
                    timeout=aiohttp.ClientTimeout(total=15, connect=8)))
                stt = await stack.enter_async_context(stt_client.ws_connect(
                    conversation.STT_URL, params=conversation.STT_PARAMS,
                    headers={"X-API-Key": key}, heartbeat=15, max_msg_size=1024*1024))
                connected = await asyncio.wait_for(stt.receive_json(), 10)
                if connected.get("type") != "connected":
                    raise speech.VoiceError("Cartesia could not open the microphone stream. Check STT access.")
        call = conversation.Conversation(ws, "आशा" if face == "asha" else "माया",
                                         avatar, http, voice_id, model, stt, polly)
        await call.run(allowed)


async def handle(ws, portraits, vault, owner_key, allowed, gpu):
    await ws.accept()
    error = None
    try:
        if call_lock.locked():
            raise speech.VoiceError("Another call is still active. Please try again in a few seconds.")
        async with call_lock:
            opts = await asyncio.wait_for(ws.receive_json(), 20)
            if opts.get("provider") == "cartesia":
                key = vault.unlock(owner_key) or os.getenv("CARTESIA_API_KEY")
                voice = vault.describe()[1] or os.getenv("CARTESIA_VOICE_ID", "")
            else:
                key = voice = None
            await run(ws, opts, portraits, key, voice, allowed, gpu)
    except WebSocketDisconnect:
        pass
    except speech.VoiceError as exc:
        error = str(exc)
    except aiohttp.WSServerHandshakeError as exc:
        error = f"Cartesia transcription returned HTTP {exc.status}. Check your key and STT permissions."
    except Exception:
        error = "Call failed. Check your connection, microphone settings and AWS access."
    finally:
        with contextlib.suppress(Exception):
            if error:
                await ws.send_json({"type": "error", "text": error})
            await ws.close()
