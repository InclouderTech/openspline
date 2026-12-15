import asyncio
import base64
from io import BytesIO
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch

from PIL import Image
from products import PublicResolver, fetch, linked_inputs, metadata, product_jpeg, public_url, safe_ip


class ProductTests(IsolatedAsyncioTestCase):
    def test_public_https_only(self):
        for url in ("http://shop.test", "https://user@shop.test", "https://localhost/p",
                    "https://shop.test:9000", "https://[::1]/", "https://127.0.0.1/",
                    "https://shop.test\\@private.test", 12, None):
            with self.subTest(url=url), self.assertRaises(ValueError):
                public_url(url)
        self.assertEqual(str(public_url("https://shop.test/item?q=1#fragment")), "https://shop.test/item?q=1")
        for ip in ("169.254.169.254", "10.22.1.2", "192.168.1.4", "127.0.0.1", "224.0.0.1", "::1"):
            self.assertFalse(safe_ip(ip))

    async def test_mixed_dns_answers_are_rejected(self):
        replies = [(2, 1, 6, "", (addr, 443)) for addr in ("8.8.8.8", "172.16.0.3")]
        with patch.object(asyncio.get_running_loop(), "getaddrinfo", AsyncMock(return_value=replies)):
            with self.assertRaises(ValueError):
                await PublicResolver().resolve("shop.test", 443)

    async def test_revalidate_redirect(self):
        class Redirect:
            status, headers = 302, {"Location": "https://127.0.0.1/"}
            async def __aenter__(self):
                return self
            async def __aexit__(self, *args):
                pass
        class Client:
            count = 0
            def get(self, url, allow_redirects):
                self.count += 1
                return Redirect()
        client = Client()
        with self.assertRaises(ValueError):
            await fetch(client, "https://shop.test/")
        self.assertEqual(client.count, 1)

    def test_gallery(self):
        html = b'''<meta property="og:image" content="/shirt.jpg">
          <script type="application/ld+json">{"@graph":[{"@type":"Product","name":"Navy shirt",
          "image":["/shirt.jpg",{"url":"//cdn.shop.test/side.jpg"},"file:///ignored"]}]}</script>'''
        self.assertEqual(metadata(html, "https://shop.test/products/1"),
                         ("Navy shirt", ["https://shop.test/shirt.jpg", "https://cdn.shop.test/side.jpg"]))
        self.assertEqual(metadata(b'<title>Blue</title><meta name="twitter:image" content="front.png">',
                                  "https://shop.test/p/"), ("Blue", ["https://shop.test/p/front.png"]))

    def test_myntra_gallery(self):
        page = br'<script>{"image":"https:\/\/assets.myntassets.com\/a\/polo.jpg"}</script>'
        self.assertEqual(metadata(page, "https://www.myntra.com/product")[1],
                         ["https://assets.myntassets.com/a/polo.jpg"])

    def test_decode_and_reject_ambiguous_inputs(self):
        src = BytesIO()
        Image.new("RGBA", (420, 650), (0, 0, 0, 0)).save(src, "PNG")
        jpeg = product_jpeg(src.getvalue())
        self.assertTrue(base64.b64decode(jpeg.split(",")[1]).startswith(b"\xff\xd8"))
        product = dict(image=jpeg, category="tops", short=True, kind="model")
        args = linked_inputs(dict(product=product, person_image=jpeg))
        self.assertEqual(args[1].getpixel((0, 0)), (255, 255, 255))
        self.assertEqual(args[2:], ("tops", "model", True))
        for change in (dict(category="other"), dict(kind=None), dict(short=1), dict(image="file:///x")):
            with self.assertRaises(ValueError):
                linked_inputs(dict(product={**product, **change}, person_image=jpeg))
        for invalid in ("../man", "man"):
            with self.assertRaises(ValueError):
                linked_inputs(dict(product=product, sample=invalid, person_image=jpeg))
        with self.assertRaises(ValueError):
            linked_inputs(dict(product=product, sample="../man"))
