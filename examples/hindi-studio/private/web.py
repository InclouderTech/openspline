"""Serve the whole application on loopback behind a temporary HTTPS tunnel."""
import asyncio
import hashlib
import hmac
import json
import os
import re
import secrets
import time
from pathlib import Path

from aiohttp import web
from session import serve
from local import LocalCall
from listening import portrait_id

HERE = Path(__file__).resolve().parent
LIMIT = int(os.environ["ROOM_EXPIRES"])
IDLE = 15
ID = secrets.token_urlsafe(36)
TRUST = Path("access.sha256").read_text().strip()
LOCAL = os.environ["BIND_IP"]
PUBLIC = os.environ["ADVERTISE_IP"]


@web.middleware
async def headers(request, handler):
    if request.method not in ("GET", "HEAD"):
        if request.headers.get("Origin") != "https://" + request.host or request.content_type != "application/json":
            raise web.HTTPForbidden()
    response = await handler(request)
    response.headers.update({
        "Cache-Control":"private, no-store",
        "X-Content-Type-Options":"nosniff",
        "X-Frame-Options":"DENY",
        "Referrer-Policy":"no-referrer",
        "Permissions-Policy":"camera=(), microphone=(self), geolocation=()",
        "Content-Security-Policy":"default-src 'none'; connect-src 'self'; img-src 'self'; "
            "media-src 'self' blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
            "frame-ancestors 'none'; base-uri 'none'; form-action 'none'"})
    return response


def signed_in(request):
    return hmac.compare_digest(request.cookies.get("__Host-hindi","").encode(),ID.encode())


class App:
    def __init__(self):
        self.local = LocalCall()
        self.task = None
        self.last = time.monotonic()
        self.failed = []
        self.routes = web.Application(middlewares=[headers],client_max_size=80000)
        for path, handler in [("/",self.page),("/asha.png",self.image),("/maya.png",self.image)]:
            self.routes.router.add_get(path, handler)
        self.routes.router.add_post("/login",self.login)
        self.routes.router.add_post("/forget",self.forget)
        self.routes.router.add_put("/call",self.offer)

    async def page(self, request):
        if not signed_in(request):
            return web.Response(text=(HERE/"login.html").read_text(),content_type="text/html")
        config = dict(onVm=True, offer="/call", asha="/asha.png", maya="/maya.png",
                      voiceSaved=bool(getattr(self.local,"saved",None)),
                      expires=LIMIT, idle=IDLE, liteOnly=bool(os.getenv("ONLY_LITE")))
        doc = (HERE/"room.html").read_text().replace("__ROOM_CONFIG__",json.dumps(config))
        for face in ("asha","maya"):
            if Path(face+".png").is_file():
                preview = Path("listening") / (portrait_id(face+".png") + ".b64")
                if preview.is_file():
                    doc = doc.replace("__PREVIEW_" + face.upper() + "__",preview.read_text())
        if Path("brain.sock").is_symlink():
            doc = doc.replace("const openAI=false;", "const openAI=true;")
        return web.Response(text=doc,content_type="text/html")

    async def image(self, request):
        if not signed_in(request):
            raise web.HTTPUnauthorized()
        return web.Response(body=Path(request.path[1:]).read_bytes(),content_type="image/png")

    async def login(self, request):
        now = time.monotonic()
        self.failed = [t for t in self.failed if t > now-60]
        if len(self.failed) >= 15:
            raise web.HTTPTooManyRequests()
        payload = await request.json()
        raw = payload.get("code") if isinstance(payload,dict) else None
        if not isinstance(raw,str) or not hmac.compare_digest(
                hashlib.sha256(raw.strip().encode()).hexdigest(),TRUST):
            self.failed.append(now)
            raise web.HTTPUnauthorized()
        reply = web.json_response({"ok":True})
        reply.set_cookie("__Host-hindi",ID,httponly=True,secure=True,samesite="Strict",path="/",
                         max_age=max(0,int(LIMIT-time.time())) if LIMIT else 43200)
        self.last = now
        return reply

    async def forget(self, request):
        if not signed_in(request):
            raise web.HTTPUnauthorized()
        if self.task and not self.task.done():
            raise web.HTTPConflict()
        self.local.saved = None
        return web.json_response({"ok":True})

    async def offer(self, request):
        if not signed_in(request):
            raise web.HTTPUnauthorized()
        offer = await request.json()
        if (not isinstance(offer,dict) or offer.get("face") not in ("asha","maya")
                or offer.get("model") not in ("quick","fast","pro")
                or (os.getenv("ONLY_LITE") and offer.get("model")=="pro")
                or not re.fullmatch("[0-9a-f]{32}",str(offer.get("id","")))
                or not isinstance(offer.get("sdp"),str)):
            raise web.HTTPBadRequest()
        if self.task and not self.task.done():
            raise web.HTTPConflict()
        ready = asyncio.get_running_loop().create_future()

        async def publish(name, obj):
            if name=="answer" and not ready.done():
                ready.set_result(obj)
            if name=="status":
                print("Session",obj.get("stage"),obj.get("error",""),obj.get("lines",""),flush=True)

        async def run():
            try:
                await serve(offer, LOCAL, PUBLIC, {"port":41533}, publish, handler=self.local)
            finally:
                self.last = time.monotonic()
                if not ready.done():
                    ready.set_result(None)
        self.task = asyncio.create_task(run())
        answer = await asyncio.wait_for(ready, timeout=18)
        if not answer:
            raise web.HTTPBadRequest()
        return web.json_response(answer)

    async def run(self):
        runner = web.AppRunner(self.routes, access_log=None)
        await runner.setup()
        await web.TCPSite(runner, "127.0.0.1", 8088).start()
        print("VM ready",flush=True)
        while not LIMIT or time.time()<LIMIT:
            await asyncio.sleep(2)
            if self.task and not self.task.done():
                continue
            if LIMIT and time.monotonic()-self.last > IDLE*60:
                break
        if self.task and not self.task.done():
            self.task.cancel()
            await asyncio.gather(self.task,return_exceptions=True)
        await runner.cleanup()


if __name__ == "__main__":
    asyncio.run(App().run())
