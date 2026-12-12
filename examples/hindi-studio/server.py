"""Single-owner Pipecat studio. Loopback only, one GPU and one turn at a time."""

import asyncio
import contextlib
import hashlib
import os
import re
import secrets
import time
from collections import deque
from pathlib import Path

import uvicorn
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, Field, SecretStr

import speech
import call_server
from cloud import Cloud
from vault import Vault

os.umask(0o077)
HERE = Path(__file__).resolve().parent
HOME = Path(os.environ.get("STUDIO_HOME", Path.home() / ".local/share/openspline-hindi"))
load_dotenv(HOME / "cloud.env", interpolate=False)
if os.getenv("STUDIO_VOICE_FILE"):
    load_dotenv(os.environ["STUDIO_VOICE_FILE"], interpolate=False)
PORT = int(os.environ.get("STUDIO_PORT", "7861"))
ORIGIN = f"http://127.0.0.1:{PORT}"
PORTRAITS = {"asha": HERE / "asha.png"}
if os.getenv("STUDIO_MAYA") and Path(os.environ["STUDIO_MAYA"]).is_file():
    PORTRAITS["maya"] = Path(os.environ["STUDIO_MAYA"])
vault = Vault(HOME)
SAMPLE = Path(os.environ.get("STUDIO_SAMPLE", HOME / "sample.mp4"))
gpu = Cloud(HOME)
sessions = {}
failures = deque()
login_lock = asyncio.Lock()
turn = asyncio.Lock()
notice = ""
busy = ""
worker_task = None
worker_lock = asyncio.Lock()


async def monitor():
    global notice
    while True:
        now = time.monotonic()
        for digest in list(sessions):
            if sessions[digest][2] < now:
                sessions.pop(digest)
        if gpu.current() and not worker_lock.locked() and not turn.locked():
            async with worker_lock:
                try:
                    if await asyncio.to_thread(gpu.refresh) == "failed":
                        notice = "The GPU could not start. Check the AWS and model settings."
                    elif notice.startswith("Worker status"):
                        notice = ""
                except Exception:
                    notice = "Worker status unavailable. Check your AWS connection."
        await asyncio.sleep(4)


@contextlib.asynccontextmanager
async def lifespan(app):
    poll = asyncio.create_task(monitor())
    try:
        yield
    finally:
        poll.cancel()
        await asyncio.gather(poll, return_exceptions=True)
        if worker_task:
            await asyncio.gather(worker_task, return_exceptions=True)
        if gpu.current():
            await asyncio.to_thread(gpu.stop)


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def local_only(req: Request, call_next):
    h = req.headers
    landing = req.method == "GET" and req.url.path == "/"
    if (h.get("host") != ORIGIN.split("//")[1]
            or h.get("origin", ORIGIN) != ORIGIN
            or (not landing and h.get("sec-fetch-site", "none") not in ("none", "same-origin"))
            or (req.method != "GET" and (h.get("origin") != ORIGIN
                or h.get("content-type", "").split(";")[0] != "application/json"
                or h.get("x-studio") != "1"))):
        return Response(status_code=403)
    if req.method != "GET" and (not h.get("content-length", "").isdigit()
                                or int(h["content-length"]) > 8192):
        return Response(status_code=413)
    r = await call_next(req)
    r.headers["Cache-Control"] = "no-store"
    r.headers["Content-Security-Policy"] = ("default-src 'self'; media-src 'self' blob:; "
                                            f"connect-src 'self' ws://127.0.0.1:{PORT} "
                                            "http://127.0.0.1:7863 ws://127.0.0.1:7863; "
                                            "object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
    r.headers["Referrer-Policy"] = "no-referrer"
    r.headers["X-Content-Type-Options"] = "nosniff"
    return r


@app.exception_handler(RequestValidationError)
async def invalid(request, exc):
    return JSONResponse({"detail": "Please check the values you entered."}, status_code=422)


def digest(req):
    return hashlib.sha256(req.cookies.get("studio", "").encode()).digest()


def owner(req):
    session = sessions.get(digest(req))
    if not session or time.monotonic() >= session[2]:
        raise HTTPException(401, "Please sign in again.")
    return session[:2]


@app.get("/")
async def index():
    return FileResponse(HERE / "index.html")


@app.get("/assets/{name}")
async def assets(name: str):
    if name in ("app.js", "style.css", "asha.png", "call.js", "mic-worklet.js"):
        return FileResponse(HERE / name)
    if name in ("socket.js", "playout.js"):
        return FileResponse(HERE.parents[1] / "packages/server/src/openspline_server/static/browser" / name)
    if name == "maya.png" and "maya" in PORTRAITS:
        return FileResponse(PORTRAITS["maya"])
    raise HTTPException(404)


@app.websocket("/api/live")
async def live(ws: WebSocket):
    if ws.headers.get("origin") != ORIGIN or ws.headers.get("host") != ORIGIN.split("//")[1]:
        return await ws.close(code=4403)
    sid = digest(ws)

    def allowed():
        entry = sessions.get(sid)
        return entry is not None and entry[2] > time.monotonic()

    if not allowed():
        return await ws.close(code=4401)
    if turn.locked() or (worker_task and not worker_task.done()):
        return await ws.close(code=4410)
    await call_server.handle(ws, PORTRAITS, vault, sessions[sid][1], allowed, gpu)


@app.get("/api/state")
async def state(req: Request):
    try:
        user, _ = owner(req)
    except HTTPException:
        return dict(setup=not vault.exists(), user=None)
    saved, voice = vault.describe()
    current = gpu.current()
    return dict(user=user, saved=bool(saved), voice=voice,
                configured=bool(os.getenv("CARTESIA_API_KEY")),
                faces=list(PORTRAITS), busy=busy, stage=gpu.stage,
                worker=bool(current), notice=notice,
                live_pro=bool(current and current.get("live")),
                gpu_type=current.get("instance_type") if current else None,
                block=gpu.progress.get("block", 0), total=gpu.progress.get("total", 0),
                sample=SAMPLE.is_file(),
                remaining=max(0, int(current["start"] + 1800 - time.time())) if current else 0)


@app.get("/api/sample")
async def sample(req: Request):
    owner(req)
    if not SAMPLE.is_file():
        raise HTTPException(404)
    return FileResponse(SAMPLE, media_type="video/mp4")


class Credentials(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: SecretStr = Field(min_length=12, max_length=256)


@app.post("/api/account/{mode}")
async def account(mode: str, data: Credentials):
    name = data.username.strip()
    if not name or mode not in ("register", "login"):
        raise HTTPException(400, "Enter a username.")
    async with login_lock:
        now = time.monotonic()
        while failures and failures[0] < now - 60:
            failures.popleft()
        if len(failures) >= 5:
            raise HTTPException(429, "Too many attempts. Wait one minute.")
        fn = vault.login if mode == "login" else vault.register
        key = await asyncio.to_thread(fn, name, data.password.get_secret_value())
        if not key:
            failures.append(now)
            raise HTTPException(401, "Account already exists." if mode == "register"
                                else "Check your username and password.")
        failures.clear()
        token = secrets.token_urlsafe(32)
        sessions.clear()
        sessions[hashlib.sha256(token.encode()).digest()] = (name, key, now + 3600)
        response = JSONResponse({"ok": True})
        response.set_cookie("studio", token, max_age=3600, httponly=True, samesite="strict", path="/api")
        return response


@app.post("/api/logout")
async def logout(req: Request):
    sessions.pop(digest(req), None)
    r = JSONResponse({"ok": True})
    r.delete_cookie("studio", path="/api")
    return r


class Voice(BaseModel):
    secret: SecretStr | None = Field(default=None, max_length=512)
    voice: str = Field(default="", max_length=100, pattern=r"^[A-Za-z0-9_-]*$")
    remove: bool = False


@app.post("/api/voice")
async def voice(req: Request, data: Voice):
    _, key = owner(req)
    secret = data.secret.get_secret_value().strip() if data.secret else None
    if secret and not re.fullmatch(r"[!-~]{10,512}", secret):
        raise HTTPException(400, "Check the Cartesia API key.")
    vault.set_voice(key, "" if data.remove else secret or None, "" if data.remove else data.voice)
    return {"ok": True}


async def change_worker(action):
    global notice
    async with worker_lock:
        try:
            if action == "stop":
                await asyncio.to_thread(gpu.stop)
            else:
                await asyncio.to_thread(gpu.start, live=action == "start-live")
        except Exception as exc:
            notice = f"AWS could not {action} the worker ({type(exc).__name__}). Check the private cloud settings."


@app.post("/api/worker/{action}")
async def worker(req: Request, action: str):
    global notice, worker_task
    owner(req)
    if action not in ("start", "start-live", "stop"):
        raise HTTPException(404)
    if call_server.call_lock.locked() or turn.locked() or (worker_task and not worker_task.done()):
        raise HTTPException(409, "Wait for the current operation to finish.")
    notice = ""
    worker_task = asyncio.create_task(change_worker(action))
    return {"ok": True}


class Turn(BaseModel):
    text: str = Field(min_length=1, max_length=360)
    face: str = "asha"
    provider: str = "cartesia"
    size: int = 640
    seed: int = 42
    audio_only: bool = False


@app.post("/api/speak")
async def speak(req: Request, data: Turn):
    global busy
    _, key = owner(req)
    if (data.face not in PORTRAITS or data.provider not in ("cartesia", "preview")
            or data.size not in (512, 640) or data.seed not in (0, 42, 123) or not data.text.strip()):
        raise HTTPException(400, "Select a portrait, voice and a short Hindi message.")
    if call_server.call_lock.locked() or turn.locked() or (worker_task and not worker_task.done()):
        raise HTTPException(409, "A request is already running.")
    if not data.audio_only and (not gpu.current() or gpu.stage not in ("ready", "complete", "error")):
        raise HTTPException(409, "Start AWS Pro and wait for the GPU to be ready.")
    fn = speech.preview
    if data.provider == "cartesia":
        secret = vault.unlock(key) or os.getenv("CARTESIA_API_KEY")
        if not secret:
            raise HTTPException(400, "Save a Cartesia API key in Voice settings first.")
        voice_id = vault.describe()[1] or os.getenv("CARTESIA_VOICE_ID", "")

        async def fn(text):
            return await speech.cartesia(text, secret, voice_id)

    async with turn:
        try:
            busy = "speech"
            audio = await speech.synthesize(data.text.strip(), fn)
            if data.audio_only:
                return Response(audio, media_type="audio/wav")
            busy = "render"
            video, stats = await asyncio.to_thread(gpu.render, PORTRAITS[data.face].read_bytes(),
                                                   audio, data.size, data.seed)
            if not video:
                raise RuntimeError("Empty video")
            return Response(video, media_type="video/mp4",
                            headers={"X-Frames": str(stats["output_frames"])})
        except speech.VoiceError as e:
            raise HTTPException(502, str(e)) from None
        except Exception:
            raise HTTPException(502, "The turn failed. Check worker status and try a shorter message.") from None
        finally:
            busy = ""


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=PORT, access_log=False, ws_per_message_deflate=False)
