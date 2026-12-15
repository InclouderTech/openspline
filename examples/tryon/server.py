"""Private, in-memory virtual try-on service behind an HTTPS proxy."""
import asyncio
from collections import deque
from io import BytesIO
import json
from urllib.parse import urlencode
import hmac
import secrets
import time

from aiohttp import web
from accounts import Accounts
from products import import_link
from engine import APP, ASSETS, LOOKS, SAMPLES, MENS, Fitting, decode, reference

LIMIT = 10*1024*1024
SESSION = "__Host-fitting"
SESSION_TTL = 12 * 3600
PUBLIC = {"/login", "/login.js", "/login-look.jpg", "/session", "/logout", "/api/health"}
PAGES = {"/", "/mirror/", "/mirror"}
IMAGES = {f"{k}.jpg" for k in ("person","man",*SAMPLES)} | {f"{k}-result.jpg" for k in SAMPLES}
STATIC = {"index.html":"text/html","style.css":"text/css","app.js":"text/javascript",
          "product-ui.js":"text/javascript", "product-ui.css":"text/css"}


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
        if response.status == 200 and (request.path.endswith((".task", ".tflite", ".wasm", ".mjs"))
                                       or request.path.startswith("/mirror/wasm/")):
            response.headers["Cache-Control"] = "private, max-age=86400"
    return response


class Studio:
    def __init__(self, engine, accounts, looks=LOOKS, edge=None):
        self.engine = engine
        self.looks = looks
        self.accounts = accounts
        self.edge = edge
        self.checking = asyncio.Lock()
        self.sessions = {}
        self.errors = deque()
        self.task = None
        self.app = web.Application(middlewares=[guard, self.protect],client_max_size=2*LIMIT+4096)
        for name in ("/","/style.css","/app.js","/product-ui.js","/product-ui.css"):
            self.app.router.add_get(name,self.page)
        self.app.router.add_get("/looks/{file}",self.sample)
        self.app.router.add_get("/session",self.session)
        for name in ("/login", "/login.js", "/login-look.jpg"):
            self.app.router.add_get(name, self.sign_in_page)
        self.app.router.add_post("/login",self.login)
        self.app.router.add_post("/logout",self.logout)
        self.app.router.add_post("/fit",self.fit)
        self.app.router.add_post("/api/product",import_link)

    @web.middleware
    async def protect(self, request, handler):
        path = request.path
        navigation = request.method in ("GET", "HEAD")
        if self.edge:
            local = request.remote == "127.0.0.1"
            if local and navigation and path == "/api/health":
                return await handler(request)
            if local and navigation and path in PAGES | {"/login"}:
                return web.Response(status=302, headers={"Location": "https://" + self.edge["domain"] + "/login"})
            secret = request.headers.get("X-Drape-Edge", "").encode("utf-8", "replace")
            if request.host != self.edge["domain"] or not hmac.compare_digest(secret, self.edge["secret"].encode()):
                raise web.HTTPForbidden()
        if path not in PUBLIC and not self.authorized(request):
            if navigation and path in PAGES:
                target = "/login"
                if path == "/mirror/" or request.query_string:
                    target += "?" + urlencode({"next": str(request.rel_url)})
                return web.Response(status=302, headers={"Location": target})
            raise web.HTTPUnauthorized()
        if path == "/mirror":
            return web.Response(status=302, headers={"Location": "/mirror/"})
        return await handler(request)

    async def sign_in_page(self, request):
        if request.path == "/login-look.jpg":
            return web.Response(body=(self.looks/"dress-result.jpg").read_bytes(), content_type="image/jpeg")
        if request.path == "/login.js":
            return web.Response(body=(APP/"login.js").read_bytes(), content_type="text/javascript", charset="utf-8")
        if self.authorized(request):
            return web.Response(status=302, headers={"Location": "/mirror/"})
        return web.Response(body=(APP/"login.html").read_bytes(), content_type="text/html", charset="utf-8")

    def authorized(self, request):
        return self.sessions.get(request.cookies.get(SESSION),0)>time.monotonic()

    async def session(self,request):
        return web.json_response({"signedIn":self.authorized(request)})

    async def login(self, request):
        if request.content_type != "application/json" or not 0 < (request.content_length or 0) <= 4096:
            raise web.HTTPBadRequest()
        try:
            payload = await request.json()
            username, password = payload["username"], payload["password"]
            if not (isinstance(username, str) and isinstance(password, str)
                    and 0 < len(username) <= 64 and 0 < len(password) <= 256):
                raise ValueError
            username.encode()
            password.encode()
        except (ValueError, TypeError, KeyError, RecursionError):
            raise web.HTTPBadRequest()
        async with self.checking:
            now = time.monotonic()
            while self.errors and self.errors[0] < now - 60:
                self.errors.popleft()
            if len(self.errors) >= 12:
                raise web.HTTPTooManyRequests()
            if not await asyncio.to_thread(self.accounts.verify, username, password):
                self.errors.append(now)
                raise web.HTTPUnauthorized()
        self.sessions = {s:end for s,end in self.sessions.items() if end > now}
        self.sessions.pop(request.cookies.get(SESSION), None)
        token = secrets.token_urlsafe(32)
        self.sessions[token] = now + SESSION_TTL
        reply = web.json_response({"signedIn": True})
        reply.set_cookie(SESSION, token, secure=True, httponly=True, samesite="Strict",
                         path="/", max_age=SESSION_TTL)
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
                if field not in ("person","garment","preset","category","kind","model","sleeve") or field in content:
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
        return self.engine.render(person,item,data["category"],data["kind"],secrets.randbits(30),
                                  photo=True, short=data.get("preset") == "polo" or
                                  ("garment" in data and data.get("sleeve") == "short"))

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
    config = APP.parent / "edge.json"
    edge = json.loads(config.read_text()) if config.exists() else None
    hosts = ["127.0.0.1"]
    if edge:
        if not edge["domain"] or len(edge["secret"]) < 32:
            raise ValueError("Invalid edge configuration")
        hosts.append(edge["address"])
    studio=Studio(model, Accounts(), edge=edge)
    mount(studio)
    web.run_app(studio.app,host=hosts,port=8096,access_log=None)
