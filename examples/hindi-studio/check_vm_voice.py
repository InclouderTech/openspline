"""Exercise private VM voice selection, streaming and consent without cloud access."""
import asyncio
import base64
import secrets
import sys
from contextlib import AsyncExitStack
from pathlib import Path
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestServer

sys.path.insert(0, str(Path(__file__).resolve().parent / "hosted"))
from private.local import LocalCall
import speech


class Transport:
    def __init__(self):
        self.messages = []

    def emit(self, **message):
        self.messages.append(message)


async def test():
    key = secrets.token_urlsafe(26)
    audio = b"\x20\x15" * 200
    requests = []

    async def voices(request):
        assert request.headers["Authorization"] == "Bearer " + key
        assert request.query["language"] == "hi"
        return web.json_response(dict(data=[dict(id="hi-voice", language="hi")]))

    async def sonic(request):
        if request.headers["Authorization"] != "Bearer " + key:
            return web.Response(status=401)
        assert request.headers["Cartesia-Version"] == speech.VERSION
        body = await request.json()
        assert body["language"] == "hi" and body["model_id"] == "sonic-3.6"
        assert body["voice"] == "hi-voice" and body["include_history"]
        assert body["output_format"]["sample_rate"] == 24000
        requests.append(body)
        data = base64.b64encode(audio).decode()
        return web.Response(text='data: {"type":"chunk","data":"' + data +
                             '"}\n\ndata: {"type":"done","history":"next"}\n\n',
                             content_type="text/event-stream")

    app = web.Application()
    app.router.add_get("/voices", voices)
    app.router.add_post("/tts/sse", sonic)
    call = LocalCall.__new__(LocalCall)
    call.voice = object()
    transport = Transport()
    async with TestServer(app) as http, AsyncExitStack() as stack:
        stack.enter_context(patch.object(speech,"API",str(http.make_url("/")).rstrip("/")))
        assert await call.select_voice(stack,dict(provider="turbo"),transport) is call.voice
        for options in [dict(key="invalid-test", voice="hi-voice", remember=True),dict(useSaved=True)]:
            try:
                voice = await call.select_voice(stack,dict(provider="cartesia", **options),transport)
                await anext(voice.speak_local("नमस्ते"))
                raise AssertionError("Unexpected fallback")
            except speech.VoiceError:
                assert call.saved is None
        for remember in (False, True):
            options = dict(provider="cartesia", key=key, remember=remember)
            voice = await call.select_voice(stack,options,transport)
            assert "key" not in options and call.saved is None
            for text in ("आप कैसी हैं", "आज?"):
                assert b"".join([c async for c in voice.speak_local(text)]) == audio
            assert requests[-1]["history"] == "next" and "history" not in requests[-2]
            assert bool(call.saved)==remember
        again = await call.select_voice(stack,dict(provider="cartesia",useSaved=True),transport)
        assert b"".join([c async for c in again.speak_local("हाँ")]) == audio
        assert "history" not in requests[-1] and key not in str(transport.messages)
        assert transport.messages[-1]["saved"] and transport.messages[-1]["name"]=="Cartesia Sonic 3.6"
    print("PASS · VM provider selection, Hindi SSE, history, invalid key, consent, saved voice and no fallback")


if __name__=="__main__":
    asyncio.run(test())
