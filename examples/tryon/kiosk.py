"""Connect Manuj Mehrotra's Virtual Fitting Room to the same local GPU slot as Drape."""
import base64
import binascii
from contextvars import ContextVar
import os
import secrets
import sys
from io import BytesIO

from aiohttp import web
import httpx
from engine import APP, HOME, SAMPLES, LOOKS, MENS, decode, reference
from fitted import describe, live_top
from products import linked_inputs

MIRROR = HOME / "mirror"
ROOM = MIRROR / "room"
sys.path.insert(0, str(ROOM))
os.environ.update(TRYON_BACKEND="mock", SAVE_RESULTS="false")
from backend import main as upstream
from backend.tryon import TryOnBackend, TryOnError, TryOnResult

fit_result = ContextVar("fit_result", default=None)

# No provider credentials, external calls or disk writes for the kiosk backend.
class LocalRender(TryOnBackend):
    name = "aws-fashn-v1.5"

    def __init__(self, studio):
        self.studio = studio

    def process(self, req):
        prefix, _, raw = req.person_image.partition(",")
        if prefix != "data:image/jpeg;base64" or req.garment.id not in SAMPLES:
            raise ValueError
        person = decode(BytesIO(base64.b64decode(raw, validate=True)))
        path, kind = reference(req.garment.id)
        garment = decode(path)
        category = SAMPLES[req.garment.id]
        metadata = fit_result.get()
        seed = 17 if req.garment.id in {"dress", "kurta"} else 42
        return self.render(person, garment, category, kind, req.garment.id == "polo", metadata, seed)

    def process_linked(self, args):
        body, metadata = args
        inputs = linked_inputs(body)
        return self.render(*inputs, metadata, sample="sample" in body)

    def render(self, person, garment, category, kind, short, metadata, seed=42, sample=False):
        mode = (metadata or {}).get("photo")
        if mode == "retry":
            seed = secrets.randbits(30)
        clean_sample = sample and category == "tops" and not mode
        if clean_sample:
            # Keep trousers and hands intact in the mannequin preview without
            # expanding the live texture atlas to the original photo resolution.
            person.thumbnail((864, 864))
        data = self.studio.engine.render(person, garment, category, kind, seed,
                                         photo=bool(mode) or clean_sample, short=short)
        if mode:
            return data, None
        try:
            shape = describe(self.studio.engine.pipeline,data,category)
        except Exception as err:
            print("No dynamic fitting available", type(err).__name__, flush=True)
            shape = None
        if category == "tops" and metadata is not None and "live" in metadata:
            try:
                metadata["live"] = live_top(self.studio.engine.pipeline, person, data,
                                            short=short)
            except Exception as err:
                print("Live mask unavailable", type(err).__name__, flush=True)
        return data,shape

    async def run(self, req):
        try:
            data, shape = await self.studio.submit(self.process, req)
            container = fit_result.get()
            if container is not None:
                container["fit"] = shape
        except web.HTTPConflict as err:
            raise TryOnError("Another look is rendering. Please retry shortly.") from err
        except (ValueError, binascii.Error) as err:
            raise TryOnError("Retake the photo with your entire body in frame.") from err
        return TryOnResult(image="data:image/jpeg;base64," + base64.b64encode(data).decode(),
                           backend=self.name)


def frontend():
    # Adapt the pinned Apache-2.0 front end. Keep its pose solver, smoothing,
    # image transforms, controls and capture helpers. Handle camera consent locally.
    original = (ROOM / "frontend/app.js").read_text()
    def section(first, end):
        return original[original.index(first):original.index(end, original.index(first))]
    parts = [
        section("import {", "async function main()"),
        section("async function loadPose", "async function startCamera"),
        section("async function loadCatalog", "function loop("),
        section("function tickFps", "function render()"),
        section("function updateAnchors", "async function capture()"),
        section("function portraitCrop", "// ---------------------------------------------------------------- input"),
    ]
    js = "".join(parts).replace("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.0.1", "/mirror")
    js = js.replace('  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";',
                    '  "/mirror/pose.task";')
    js = js.replace('btn.title = g.name;', 'btn.title = g.name; btn.setAttribute("aria-label",g.name);')
    js = js.replace("selectGarment(g.id);", "choose(g.id);")
    js = js.replace("numPoses: 1,", "numPoses: 1, outputSegmentationMasks: true, minTrackingConfidence: 0.6,")
    if 'https://' in js:
        raise RuntimeError("Unexpected external endpoint in live mirror")
    notice = "Adapted from MANUJMEHROTRA/real_time_model (Apache 2.0, /mirror/LICENSE). Modified for AWS hosting, local assets, camera consent and rendering."
    html = (ROOM / "frontend/index.html").read_text()
    html = html.replace('<head>', '<head>\n  <link rel="icon" href="data:,">')
    html = html.replace('<div id="status" class="pill">Starting camera…</div>',
                        (APP / "toolbar.html").read_text())
    html = html.replace('Step back so your shoulders and hips are in view', 'Face forward with head and shoes in frame')
    html = html.replace('Try it on', 'See on model')
    html = html.replace('Creating your look… this can take up to a minute', 'Creating your look…')
    html = html.replace("<title>Virtual Fitting Room</title>", "<title>Drape · Fitting room</title>")
    css = (ROOM / "frontend/style.css").read_text()
    return {
        "": ("text/html", "<!-- " + notice + " -->\n" + html),
        "app.js": ("text/javascript", "// " + notice + "\n" + js + "\n".join(
            (APP / name).read_text() for name in ("outline.js", "wear.js", "mannequin.js", "volume.js",
                                                 "foreground.js", "personal.js", "product-ui.js", "showroom.js", "mirror.js"))),
        "style.css": ("text/css", "/* " + notice + " */\n" + css + (APP / "mirror.css").read_text()
                      + (APP / "product-ui.css").read_text()),
    }


def mount(studio):
    upstream._backend = LocalRender(studio)
    upstream.config.TRYON_BACKEND = upstream._backend.name
    upstream._backend_error = None
    shapes = {}
    for key,category in SAMPLES.items():
        result = (LOOKS / (key+"-result.jpg")).read_bytes()
        shapes[key] = describe(studio.engine.pipeline,result,category)
        print("Fitted preview",key,bool(shapes[key]),flush=True)
    frontend()  # Check the pinned layout before accepting requests.
    files = {"LICENSE": (ROOM / "LICENSE", "text/plain"),
             "pose.task": (MIRROR / "pose.task", "application/octet-stream"),
             "foreground-worker.js": (APP / "foreground-worker.js", "text/javascript"),
             "layers.tflite": (MIRROR / "layers.tflite", "application/octet-stream"),
             "objects.tflite": (MIRROR / "objects.tflite", "application/octet-stream"),
             "vision_bundle.mjs": (MIRROR / "vision_bundle.mjs", "text/javascript")}
    for wasm in (MIRROR / "wasm").glob("vision_wasm*"):
        if wasm.suffix in {".wasm", ".js"}:
            files["wasm/" + wasm.name] = (wasm, "application/wasm" if wasm.suffix == ".wasm" else "text/javascript")

    async def page(request):
        name = request.path[len("/mirror/"):]
        if name in {"", "style.css", "app.js"}:
            mime, content = frontend()[name]
            return web.Response(text=content, content_type=mime)
        if name in files:
            path, mime = files[name]
            response = web.FileResponse(path)
            response.content_type = mime
            return response
        raise web.HTTPNotFound()

    async def linked(request):
        if request.content_type != "application/json" or not 0 < (request.content_length or 0) <= 8_010_000:
            raise web.HTTPBadRequest()
        extras = {}
        if request.query.get("photo") in ("1", "retry"):
            extras["photo"] = request.query["photo"]
        elif request.query.get("live") == "1":
            extras["live"] = None
        try:
            body = await request.json()
            data, shape = await studio.submit(upstream._backend.process_linked, (body, extras))
        except (ValueError, binascii.Error, RecursionError) as err:
            raise web.HTTPUnprocessableEntity() from err
        extras.pop("photo", None)
        image = "data:image/jpeg;base64," + base64.b64encode(data).decode()
        return web.json_response(dict(image=image, fit=shape, **extras))

    async def api(request):
        if request.method == "POST":
            if not studio.authorized(request):
                raise web.HTTPUnauthorized()
            if request.content_type != "application/json" or not 0 < (request.content_length or 0) <= 4_000_000:
                raise web.HTTPBadRequest()
        # ASGI in-process. Only three explicit routes are reachable from the web.
        transport = httpx.ASGITransport(app=upstream.app)
        extras = {}
        if request.method == "POST":
            if request.query.get("photo") in ("1", "retry"):
                extras["photo"] = request.query["photo"]
            elif request.query.get("live") == "1":
                extras["live"] = None
        token = fit_result.set(extras)
        try:
            async with httpx.AsyncClient(transport=transport, base_url="http://kiosk") as client:
                r = await client.request(request.method, request.path, content=await request.read(),
                                         headers={"Content-Type": "application/json"})
        finally:
            fit_result.reset(token)
        if request.method=="POST" and r.status_code==200:
            extras.pop("photo", None)
            return web.json_response({**r.json(), **extras})
        if r.status_code == 422:
            raise web.HTTPBadRequest()
        if request.path == "/api/catalog":
            items = [g for g in r.json() if g["id"] in shapes]
            for item in items:
                item["image"] = "/looks/" + item["id"] + ".jpg"
                item["collection"] = "men" if item["id"] in MENS else "women"
                item["fit"] = shapes[item["id"]]
                if item["id"] == "roadster":
                    item["image"] = "/looks/roadster-result.jpg"
                    item["product"] = {"brand": "Roadster", "code": "9972767",
                                       "url": "https://www.myntra.com/tshirts/roadster/the-roadster-lifestyle-co-men-black-solid-polo-collar-pure-cotton-t-shirt/9972767/buy"}
            return web.json_response(items)
        return web.Response(body=r.content, status=r.status_code, content_type="application/json")

    studio.app.router.add_get("/mirror/{name:.*}", page)
    studio.app.router.add_get("/api/health", api)
    studio.app.router.add_get("/api/catalog", api)
    studio.app.router.add_post("/api/tryon", api)
    studio.app.router.add_post("/api/linked", linked)
