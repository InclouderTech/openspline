"""Private, in-memory virtual try-on service behind a dedicated HTTPS tunnel."""
import asyncio
from collections import deque
from io import BytesIO
import hashlib
import hmac
import secrets
import time

from aiohttp import web
from engine import APP, ASSETS, LOOKS, SAMPLES, MENS, Fitting, decode, reference

LIMIT = 10*1024*1024
SESSION = "__Host-fitting"
IMAGES = {f"{k}.jpg" for k in ("person","man",*SAMPLES)} | {f"{k}-result.jpg" for k in SAMPLES}
STATIC = {"index.html":"text/html","style.css":"text/css","app.js":"text/javascript"}


@web.middleware
async def guard(request, handler):
    try:
        if request.method not in ("GET","HEAD"):
            if request.headers.get("Origin")!="https://"+request.host or request.headers.get("X-Fitting")!="1":
                raise web.HTTPForbidden()
        response = await handler(request)
    except web.HTTPException as error:
        response = web.Response(status=error.status)
    response.headers.update({
        "Cache-Control":"private, no-store",
        "X-Content-Type-Options":"nosniff",
        "X-Frame-Options":"DENY",
        "Referrer-Policy":"no-referrer",
        "Permissions-Policy":"camera=(self), microphone=(), geolocation=()",
        "Content-Security-Policy":"default-src 'self'; img-src 'self' blob: data:; object-src 'none'; "
                                  "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; style-src 'self' 'unsafe-inline'"})
    if request.path.startswith("/mirror/"):
        response.headers["Content-Security-Policy"] += "; script-src 'self' 'wasm-unsafe-eval'; media-src 'self' blob:"
        if request.path.endswith((".task", ".tflite", ".wasm", ".mjs")) or request.path.startswith("/mirror/wasm/"):
            response.headers["Cache-Control"] = "public, max-age=86400"
    return response


class Studio:
    def __init__(self, engine, digest, looks=LOOKS):
        self.engine = engine
        self.looks = looks
        self.digest = digest
        self.sessions = {}
        self.errors = deque()
        self.task = None
        self.app = web.Application(middlewares=[guard],client_max_size=2*LIMIT+4096)
        for name in ("/","/style.css","/app.js"):
            self.app.router.add_get(name,self.page)
        self.app.router.add_get("/looks/{file}",self.sample)
        self.app.router.add_get("/session",self.session)
        self.app.router.add_post("/login",self.login)
        self.app.router.add_post("/logout",self.logout)
        self.app.router.add_post("/fit",self.fit)

    def authorized(self, request):
        return self.sessions.get(request.cookies.get(SESSION),0)>time.monotonic()

    async def session(self,request):
        return web.json_response({"signedIn":self.authorized(request)})

    async def login(self, request):
        now=time.monotonic()
        while self.errors and self.errors[0]<now-60:
            self.errors.popleft()
        if len(self.errors)>=12:
            raise web.HTTPTooManyRequests()
        if request.content_type!="application/json" or (request.content_length or 0)>4096:
            raise web.HTTPBadRequest()
        try:
            code=(await request.json()).get("code")
        except (ValueError, AttributeError):
            raise web.HTTPBadRequest()
        if not isinstance(code,str) or not hmac.compare_digest(hashlib.sha256(code.strip().encode()).hexdigest(),self.digest):
            self.errors.append(now)
            raise web.HTTPUnauthorized()
        self.sessions = {s:end for s,end in self.sessions.items() if end>now}
        token=secrets.token_urlsafe(32)
        self.sessions[token]=now+4*3600
        reply=web.json_response({"signedIn":True})
        reply.set_cookie(SESSION,token,secure=True,httponly=True,samesite="Strict",path="/",max_age=14400)
        return reply

    async def logout(self,request):
        self.sessions.pop(request.cookies.get(SESSION),None)
        reply=web.json_response({"signedIn":False})
        reply.set_cookie(SESSION,"",secure=True,httponly=True,samesite="Strict",path="/",max_age=0)
        return reply

    async def page(self,request):
        if request.path == "/" and request.query.get("mode") != "photo" and "demo" not in request.query:
            url = "/mirror/" + ("?collection=men" if request.query.get("collection") == "men" else "")
            return web.Response(status=302, headers={"Location": url})
        name=request.path[1:] or "index.html"
        return web.Response(body=(APP/name).read_bytes(),content_type=STATIC[name],charset="utf-8")

    async def sample(self,request):
        name=request.match_info["file"]
        if name not in IMAGES or not (self.looks/name).is_file():
            raise web.HTTPNotFound()
        return web.Response(body=(self.looks/name).read_bytes(),content_type="image/jpeg")

    async def read_form(self, request):
        if request.content_type!="multipart/form-data" or (request.content_length or 0)>LIMIT*2+4096:
            raise web.HTTPBadRequest()
        content={}
        try:
            async for part in await request.multipart():
                field=getattr(part,"name",None)
                if field not in ("person","garment","preset","category","kind","model") or field in content:
                    raise web.HTTPBadRequest()
                file=field in ("person","garment")
                buf=bytearray()
                while block:=await part.read_chunk(65536):
                    buf.extend(block)
                    if len(buf)>(LIMIT if file else 32):
                        raise web.HTTPRequestEntityTooLarge(max_size=LIMIT,actual_size=len(buf))
                content[field]=buf if file else buf.decode()
        except (ValueError,UnicodeError,AssertionError):
            raise web.HTTPBadRequest()
        preset=content.get("preset")
        if preset in SAMPLES and "garment" not in content:
            content.update(category=SAMPLES[preset],kind=reference(preset)[1])
        elif preset or not content.get("garment") or content.get("category") not in SAMPLES.values() or content.get("kind") not in ("model","flat-lay"):
            raise web.HTTPBadRequest()
        return content

    def process(self, data):
        male = data.get("model")=="man" or data.get("preset") in MENS
        person=decode(BytesIO(data["person"]) if "person" in data else ASSETS/("man.png" if male else "person.png"))
        item=decode(BytesIO(data["garment"]) if "garment" in data else reference(data["preset"])[0])
        return self.engine.render(person,item,data["category"],data["kind"],secrets.randbits(30))

    async def fit(self, request):
        if not self.authorized(request):
            raise web.HTTPUnauthorized()
        if self.task and not self.task.done():
            raise web.HTTPConflict()
        data=await self.read_form(request)
        try:
            output=await self.submit(self.process,data)
        except ValueError as e:
            raise web.HTTPUnprocessableEntity() from e
        except web.HTTPException:
            raise
        except Exception as e:
            print("Rendering failed",type(e).__name__,flush=True)
            raise web.HTTPInternalServerError() from e
        return web.Response(body=output, content_type="image/jpeg")

    async def submit(self, process, data):
        if self.task and not self.task.done():
            raise web.HTTPConflict()
        self.task=task=asyncio.create_task(asyncio.to_thread(process,data))
        # Hold the GPU slot until inference finishes, even if the tab disconnects.
        task.add_done_callback(self.finished)
        return await asyncio.shield(task)

    def finished(self, task):
        if not task.cancelled():
            task.exception()
        if self.task is task:
            self.task=None


if __name__=="__main__":
    from kiosk import mount
    model=Fitting()
    model.prepare()
    studio=Studio(model,(APP/"access.sha256").read_text().strip())
    mount(studio)
    web.run_app(studio.app,host="127.0.0.1",port=8096,access_log=None)
