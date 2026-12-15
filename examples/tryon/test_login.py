"""Run with python -m unittest test_login. No GPU or cloud credentials needed."""
from pathlib import Path
import secrets
import tempfile
from unittest import IsolatedAsyncioTestCase
from urllib.parse import parse_qs, urlsplit

from aiohttp.test_utils import TestClient, TestServer
from accounts import Accounts
from server import SESSION, SESSION_TTL, Studio


class LoginTests(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.db = Accounts(Path(directory.name) / "test.db")
        self.studio = Studio(None, self.db)
        self.client = TestClient(TestServer(self.studio.app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        self.headers = {"Origin": "https://" + self.client.make_url("/").raw_authority, "X-Fitting": "1"}

    async def test_login_required(self):
        for path in ("/", "/?mode=photo", "/mirror/", "/mirror/?collection=men&demo=roadster"):
            response = await self.client.get(path, allow_redirects=False)
            self.assertEqual(response.status, 302)
            target = urlsplit(response.headers["Location"])
            self.assertEqual(target.path, "/login")
            if path != "/":
                self.assertEqual(parse_qs(target.query)["next"], [path])
        page = await (await self.client.get("/login")).text()
        self.assertIn('autocomplete="current-password"', page)
        self.assertNotIn("call code", page)
        for path in ("/api/catalog", "/mirror/pose.task", "/looks/person.jpg", "/app.js", "/product-ui.js"):
            response = await self.client.get(path)
            self.assertEqual(response.status, 401)
            self.assertIn("no-store", response.headers["Cache-Control"])
        for path in ("/fit", "/api/tryon", "/api/product", "/api/linked"):
            response = await self.client.post(path, headers=self.headers, json={})
            self.assertEqual(response.status, 401)

    async def test_login_and_revocation(self):
        password = secrets.token_urlsafe(24)
        await self.make_account(password)
        credentials = {"username": "demo", "password": password}
        reply = await self.client.post("/login", headers=self.headers, json=credentials)
        self.assertEqual(reply.status, 200)
        cookie = reply.cookies[SESSION]
        self.assertTrue(cookie["httponly"] and cookie["secure"])
        self.assertEqual(cookie["samesite"], "Strict")
        self.assertEqual(int(cookie["max-age"]), SESSION_TTL)
        headers = {**self.headers, "Cookie": SESSION + "=" + cookie.value}
        response = await self.client.get("/?mode=photo", headers=headers)
        self.assertEqual(response.status, 200)
        self.assertIn('id="logout"', await response.text())
        self.assertNotIn('id="sign"', await response.text())
        self.assertTrue((await (await self.client.get("/session", headers=headers)).json())["signedIn"])
        self.assertEqual((await self.client.post("/logout", headers=headers)).status, 200)
        self.assertEqual((await self.client.get("/app.js", headers=headers)).status, 401)

    async def make_account(self, password):
        import asyncio
        await asyncio.to_thread(self.db.set_password, "demo", password)
        self.assertNotIn(password.encode(), self.db.path.read_bytes())

    async def test_invalid_login(self):
        async def post(data, headers=None):
            return (await self.client.post("/login", json=data, headers=headers or self.headers)).status
        await self.make_account(secrets.token_urlsafe(24))
        attempt = {"username": "demo", "password": "invalid"}
        self.assertEqual(await post(attempt, {"Origin": "https://unrelated.invalid", "X-Fitting": "1"}), 403)
        self.assertEqual(await post({"code": "old-code"}), 400)
        self.assertEqual(await post(attempt), 401)
        self.assertEqual(await post({**attempt, "username": "unknown"}), 401)
        self.studio.errors.extend([self.studio.errors[-1]] * 10)
        self.assertEqual(await post(attempt), 429)
        self.assertFalse(self.studio.sessions)

    async def test_legacy_link_redirects_without_accepting_login(self):
        self.studio.edge = {"domain": "example.invalid", "secret": secrets.token_urlsafe(32)}
        for path in ("/", "/login", "/mirror/"):
            response = await self.client.get(path, allow_redirects=False)
            self.assertEqual(response.headers["Location"], "https://example.invalid/login")
        response = await self.client.post("/login", headers=self.headers, json={})
        self.assertEqual(response.status, 403)
