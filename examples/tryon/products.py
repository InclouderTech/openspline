"""Read public HTTPS product metadata and return re-encoded garment images."""
import asyncio
import base64
import html
from html.parser import HTMLParser
import ipaddress
from io import BytesIO
import json
import re
import socket
from urllib.parse import urljoin

from aiohttp import ClientSession, ClientTimeout, ClientError, DummyCookieJar, TCPConnector, web
from aiohttp.abc import AbstractResolver
from yarl import URL
from PIL import Image

from engine import ASSETS, RETAIL, SAMPLES, decode

MAX_PAGE = 3_000_000
MAX_IMAGE = 10 * 1024 * 1024


def public_url(raw):
    if not isinstance(raw, str) or len(raw) > 3000 or any(c in raw for c in "\r\n\t\\"):
        raise ValueError
    url = URL(raw.strip()).with_fragment(None)
    host = url.raw_host or ""
    if (url.scheme != "https" or url.port != 443 or url.user is not None or
            url.password is not None or not re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]{2,63}", host)):
        raise ValueError
    return url


def safe_ip(address):
    ip = ipaddress.ip_address(address)
    return ip.version == 4 and ip.is_global and not ip.is_multicast and not ip.is_reserved


class PublicResolver(AbstractResolver):
    async def resolve(self, host, port=0, family=socket.AF_INET):
        answers = await asyncio.get_running_loop().getaddrinfo(
            host, port, family=socket.AF_INET, type=socket.SOCK_STREAM)
        # The connector dials these exact addresses. Check every new host,
        # including image CDNs and the destination of each redirect.
        if not answers or not all(safe_ip(a[4][0]) for a in answers):
            raise ValueError
        return [dict(hostname=host, host=address[0], port=port, family=af,
                     proto=proto, flags=socket.AI_NUMERICHOST)
                for af, _, proto, _, address in answers]

    async def close(self):
        pass


async def fetch(client, raw, image_only=False):
    for _ in range(5):
        url = public_url(raw)
        async with client.get(url, allow_redirects=False) as response:
            if response.status in (301, 302, 303, 307, 308):
                raw = urljoin(str(url), response.headers["Location"])
                continue
            if response.status != 200 or response.headers.get("Content-Encoding", "identity") != "identity":
                raise ValueError
            page = response.content_type in ("text/html", "application/xhtml+xml")
            if page and image_only:
                raise ValueError
            limit = MAX_PAGE if page else MAX_IMAGE
            if (response.content_length or 0) > limit:
                raise ValueError
            body = bytearray()
            async for chunk in response.content.iter_chunked(65536):
                body.extend(chunk)
                if len(body) > limit:
                    raise ValueError
            return str(url), page, bytes(body)
    raise ValueError


class ProductPage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.name, self.images, self.title, self.schema = "", [], False, False

    def collect(self, data, depth=0):
        if depth > 8:
            return
        if isinstance(data, list):
            for x in data[:30]:
                self.collect(x, depth + 1)
        if not isinstance(data, dict):
            return
        if "Product" in str(data.get("@type", "")):
            if isinstance(data.get("name"), str):
                self.name = data["name"]
            photos = data.get("image") or []
            for img in (photos if isinstance(photos, list) else [photos])[:10]:
                if isinstance(img, dict):
                    img = img.get("url") or img.get("contentUrl")
                if isinstance(img, str):
                    self.images.append(img)
        for k in ("@graph", "mainEntity", "hasVariant"):
            if k in data:
                self.collect(data[k], depth + 1)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "title":
            self.title = True
        if tag == "script":
            self.schema = "ld+json" in (attrs.get("type") or "").lower()
        if tag in ("meta", "link"):
            key = (attrs.get("property") or attrs.get("name") or attrs.get("rel") or "").lower()
            value = attrs.get("content") or attrs.get("href")
            if key in ("og:image", "og:image:url", "og:image:secure_url", "twitter:image",
                       "twitter:image:src", "image_src") and value:
                self.images.append(value)
            if key == "og:title" and value:
                self.name = value

    def handle_endtag(self, tag):
        if tag == "title":
            self.title = False
        if tag == "script":
            self.schema = False

    def handle_data(self, data):
        if self.title and not self.name:
            self.name = data.strip()
        if self.schema:
            try:
                self.collect(json.loads(data))
            except (ValueError, RecursionError):
                pass


def metadata(page, url):
    parser = ProductPage()
    source = page.decode("utf-8", "replace")
    parser.feed(source)
    if URL(url).raw_host in ("myntra.com", "www.myntra.com", "m.myntra.com"):
        parser.images.extend(re.findall(
            r'https://assets\.myntassets\.com/[^"\'\s\\<>]{5,450}?\.(?:jpg|jpeg|png|webp)',
            source.replace(r"\/", "/"), flags=re.I)[:20])
    links = []
    for image in parser.images:
        try:
            link = str(public_url(urljoin(url, html.unescape(image))))
            if link not in links:
                links.append(link)
        except ValueError:
            continue
        if len(links) == 4:
            break
    return " ".join(parser.name.split())[:120], links


def product_jpeg(raw):
    im = decode(BytesIO(raw))
    im.thumbnail((1080, 1280), Image.Resampling.LANCZOS)
    buf = BytesIO()
    im.save(buf, format="JPEG", quality=93)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


def bundled_product(url):
    return (url.raw_host in ("www.myntra.com", "myntra.com", "m.myntra.com")
            and re.search(r"/9972767(?:/buy)?/?$", url.path) and RETAIL.is_file())


async def load_product(raw):
    url = public_url(raw)
    if bundled_product(url):
        return dict(name="Roadster black polo", images=[await asyncio.to_thread(
            product_jpeg, RETAIL.read_bytes())], cached=True)
    connector = TCPConnector(resolver=PublicResolver(), family=socket.AF_INET, limit=3)
    timeout = ClientTimeout(total=10, connect=4)
    async with ClientSession(connector=connector, cookie_jar=DummyCookieJar(), timeout=timeout,
                             auto_decompress=False, trust_env=False,
                             headers={"User-Agent": "Drape/1.0", "Accept-Encoding": "identity"}) as client:
        final, page, body = await fetch(client, str(url))
        if not page:
            return dict(name="Linked garment", images=[await asyncio.to_thread(product_jpeg, body)])
        name, links = await asyncio.to_thread(metadata, body, final)

        async def candidate(link):
            try:
                _, _, picture = await fetch(client, link, True)
                return await asyncio.to_thread(product_jpeg, picture)
            except (ValueError, ClientError, OSError, KeyError, asyncio.TimeoutError):
                return None

        pictures = await asyncio.gather(*(candidate(link) for link in links[:3]))
        pictures = list(dict.fromkeys(p for p in pictures if p))
        if not pictures:
            raise ValueError
        return dict(name=name or "Linked garment", images=pictures)


def linked_inputs(body):
    if not isinstance(body, dict) or not isinstance(body.get("product"), dict):
        raise ValueError
    product = body["product"]
    category, kind, short = product.get("category"), product.get("kind"), product.get("short")
    if category not in SAMPLES.values() or kind not in ("model", "flat-lay") or not isinstance(short, bool):
        raise ValueError

    def photo(value):
        if not isinstance(value, str) or not value.startswith("data:image/jpeg;base64,") or len(value) > 4_000_000:
            raise ValueError
        return decode(BytesIO(base64.b64decode(value.split(",", 1)[1], validate=True)))

    if "sample" in body:
        if body["sample"] not in ("person", "man") or "person_image" in body:
            raise ValueError
        person = decode(ASSETS / (body["sample"] + ".png"))
    else:
        person = photo(body.get("person_image"))
    return person, photo(product.get("image")), category, kind, short


# Keep page imports separate from the single GPU execution slot.
imports = asyncio.Semaphore(2)


async def import_link(request):
    if request.content_type != "application/json" or not 0 < (request.content_length or 0) <= 4096:
        raise web.HTTPBadRequest()
    try:
        data = await request.json()
        if not isinstance(data, dict):
            raise ValueError
        if imports.locked():
            return web.json_response({"error": "Two imports are running. Try again in a moment."}, status=429)
        async with imports:
            return web.json_response(await asyncio.wait_for(load_product(data.get("url")), timeout=18))
    except (ValueError, ClientError, OSError, KeyError, asyncio.TimeoutError, RecursionError):
        return web.json_response({"error": "Could not read this product. Paste a direct image link or choose a product photo."}, status=422)
