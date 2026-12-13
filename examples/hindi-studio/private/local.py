"""VM-hosted Hindi Pipecat graph with optional Cartesia synthesis."""
import asyncio
import json
import socket
from contextlib import AsyncExitStack
from pathlib import Path

import aiohttp
import av
import numpy as np

import conversation
import speech
from recognizer import HindiGPU


class Language:
    stream_phrases = True

    def converse_stream(self, *, messages, system, **kwargs):
        history = [dict(role="system", content=system[0]["text"] + " जवाब १५ शब्दों के अंदर दें।")]
        history.extend(dict(role=item["role"], content=item["content"][0]["text"]) for item in messages)

        def read():
            with socket.socket(socket.AF_UNIX) as sock:
                sock.settimeout(14)
                sock.connect("brain.sock")
                sock.sendall(json.dumps(history).encode()+b"\n")
                with sock.makefile("rb") as reply:
                    for word in reply:
                        delta = json.loads(word)
                        if not isinstance(delta, str):
                            raise RuntimeError("Model stream interrupted")
                        yield {"contentBlockDelta":{"delta":{"text":delta}}}
        return {"stream":read()}


class Voice:
    def __init__(self):
        from piper import PiperVoice
        from piper.config import SynthesisConfig

        path = next(Path("models/voice").rglob("hi_IN-priyamvada-medium.onnx"))
        self.engine = PiperVoice.load(str(path))
        self.config = SynthesisConfig(length_scale=0.98)

    def pcm(self, text, rate):
        converter = av.AudioResampler(format="s16", layout="mono", rate=rate)
        for chunk in self.engine.synthesize(text, syn_config=self.config):
            samples = np.frombuffer(chunk.audio_int16_bytes, dtype="<i2")
            audio = av.AudioFrame.from_ndarray(samples[None, :], format="s16", layout="mono")
            audio.sample_rate = chunk.sample_rate
            for frame in converter.resample(audio):
                yield frame.to_ndarray().tobytes()
        for frame in converter.resample(None):
            yield frame.to_ndarray().tobytes()

    async def prepare(self, text, avatar):
        # Only the caller that confirms the matching final transcript receives
        # this audio. Preview frames never enter the outgoing WebRTC queues.
        try:
            audio = b"".join([part async for part in self.speak_local(text)])
            samples = np.frombuffer(audio, dtype="<i2").astype(np.int32)
            voiced = np.flatnonzero(np.abs(samples)>100)
            if not len(voiced):
                return None
            audio = audio[max(0, 2*int(voiced[0])-960):]
            avatar.prefetch(audio)
            return audio
        except Exception:
            return None

    async def speak_local(self, text, draft=None):
        if draft is not None:
            audio = await draft
            if audio:
                yield audio
                return
        it = self.pcm(text, 24000)
        if not text.endswith(("।", "!", "?", ".")):
            # Keep just a short natural pause when the next phrase is on its way.
            data = await asyncio.to_thread(b"".join, it)
            samples = np.frombuffer(data, dtype="<i2").astype(np.int32)
            speech = np.flatnonzero(np.abs(samples)>100)
            if len(speech):
                yield data[:2*(int(speech[-1])+1440)]
            return
        while True:
            part = await asyncio.to_thread(next, it, None)
            if part is None:
                return
            yield part


class CartesiaVoice:
    """Only completed replies go to Sonic. No mic stream or speculative drafts."""

    def __init__(self, http, voice, on_audio):
        self.http, self.voice, self.on_audio = http, voice, on_audio
        self.continuity = {}

    async def speak_local(self, text, draft=None):
        try:
            async for chunk in conversation.sonic(self.http, text, self.voice, continuity=self.continuity):
                if self.on_audio:
                    self.on_audio()
                    self.on_audio = None
                yield chunk
        except (aiohttp.ClientError, asyncio.TimeoutError) as exc:
            raise speech.VoiceError("Cartesia is unreachable. Reconnect or choose Priyamvada.") from exc


class LocalCall:
    saved = None

    def __init__(self):
        self.voice = Voice()
        list(self.voice.pcm("नमस्ते।",24000))

    async def select_voice(self, stack, options, transport):
        provider = options.get("provider", "turbo")
        key = options.pop("key", "")
        if provider == "turbo":
            transport.emit(type="voice", name="Priyamvada")
            return self.voice
        if provider != "cartesia":
            raise speech.VoiceError("Choose Cartesia or Priyamvada for this call.")
        voice = options.get("voice", "")
        saved = options.get("useSaved") is True
        if saved:
            if not self.saved:
                raise speech.VoiceError("The saved voice expired. Reconnect your Cartesia key.")
            key, voice = self.saved
        if (not isinstance(key, str) or not 10 <= len(key) <= 512 or not key.isascii()
                or not key.isprintable() or " " in key or not isinstance(voice, str)):
            raise speech.VoiceError("Check your Cartesia key and voice ID.")
        http = await stack.enter_async_context(aiohttp.ClientSession(
            headers={"Cartesia-Version": speech.VERSION, "Authorization": "Bearer " + key},
            timeout=aiohttp.ClientTimeout(total=20, connect=6)))
        try:
            voice = await speech.choose_voice(http, voice)
        except (aiohttp.ClientError, asyncio.TimeoutError) as exc:
            raise speech.VoiceError("Could not reach Cartesia. Check the connection and retry.") from exc
        transport.emit(type="voice", name="Cartesia · connecting")

        def verified():
            if not saved and options.get("remember") is True:
                self.saved = (key, voice)
            transport.emit(type="voice", name="Cartesia Sonic 3.6", saved=self.saved is not None)

        return CartesiaVoice(http, voice, verified)

    async def __call__(self, transport, avatar, options, connected):
        async with AsyncExitStack() as stack:
            voice = await self.select_voice(stack, options, transport)
            model = Language()
            # Give Sonic a longer first phrase and preserve its prosody via SSE history.
            model.first_words = 2 if voice is self.voice else 5
            stt = await HindiGPU.open(streaming=True) if options["mic"] else None
            if stt:
                stack.push_async_callback(stt.close)
            call = conversation.Conversation(transport, "आशा" if options["face"]=="asha" else "माया",
                                              avatar, None, None, model, stt, voice)
            await call.run(connected)
