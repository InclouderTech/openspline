"""Optional Hindi call path through Amazon Transcribe and Polly (Mumbai)."""

import asyncio
import contextlib
import re

import av
import numpy as np
from amazon_transcribe.auth import StaticCredentialResolver
from amazon_transcribe.client import TranscribeStreamingClient
from botocore.config import Config

import cloud
import speech


class Transcribe:
    def __init__(self, stream):
        self.stream = stream
        self.buf = bytearray()
        self.closed = False
        self.partial = ""
        self.last_try = ""
        self.attempts = 0
        self.quiet = 0
        self.early = ""

    @classmethod
    async def open(cls):
        def client():
            c = cloud.session().get_credentials().get_frozen_credentials()
            creds = StaticCredentialResolver(c.access_key, c.secret_key, c.token)
            return TranscribeStreamingClient(region=cloud.REGION, credential_resolver=creds)

        stt = await asyncio.to_thread(client)
        conn = await stt.start_stream_transcription(
            language_code="hi-IN", media_sample_rate_hz=16000, media_encoding="pcm",
            enable_partial_results_stabilization=True, partial_results_stability="medium")
        return cls(conn)

    async def close(self):
        if self.closed:
            return
        self.closed = True
        with contextlib.suppress(Exception):
            await asyncio.wait_for(self.stream.input_stream.end_stream(), timeout=2)

    async def send_bytes(self, data):
        if self.closed:
            return
        self.buf.extend(data)
        if len(self.buf) >= 1920:  # 60 ms of single-channel PCM
            await self.stream.input_stream.send_audio_event(audio_chunk=bytes(self.buf))
            self.buf.clear()

    async def consider_pause(self, call, data):
        # Overlap recognition and generation. Only the duplex room uses
        # local endpointing, and only for a complete-sounding Hindi phrase.
        samples = np.frombuffer(data, dtype="<i2").astype(np.float32)
        if np.mean(samples * samples) > 450**2:
            if self.early and self.quiet >= 3840:
                self.early = self.partial = ""
                await call.input_event("turn.resume")
            self.quiet = 0
            return
        self.quiet += len(samples)
        fast = getattr(call.socket, "duplex", False)
        if self.early:
            return
        if (fast and self.quiet >= 4160 and len(self.partial.split()) >= 3
                and re.search(r" (?:है|हैं|क्या|होगा|बताओ|सुनाओ|बताइए|कौन|कैसे|करो|करें|चाहिए|हूँ|होते)[।?!]?$", self.partial)):
            self.early = self.partial
            await call.input_event("turn.end", self.early)
            return
        if (self.quiet >= (2240 if fast else 4000) and len(self.partial) >= 4 and self.last_try != self.partial
                and self.attempts < 2):
            self.last_try = self.partial
            self.attempts += 1
            await call.input_event("turn.eager_end", self.partial)

    async def results(self):
        async for event in self.stream.output_stream:
            for result in event.transcript.results:
                if self.closed:
                    return
                if result.alternatives:
                    yield result.alternatives[0].transcript.strip(), result.is_partial

    async def listen(self, call):
        speaking = False
        try:
            async for text, partial in self.results():
                if not text:
                    continue
                if not speaking:
                    await call.input_event("turn.start")
                    speaking = True
                if partial:
                    self.partial = text
                    if self.early:
                        continue
                    await call.input_event("turn.update", text)
                else:
                    self.partial = self.last_try = ""
                    self.attempts = 0
                    speaking = False
                    if self.early:
                        from conversation import question_key
                        previous, self.early = self.early, ""
                        if question_key(previous) == question_key(text):
                            continue
                        await call.input_event("turn.resume")
                    await call.input_event("turn.end", text)
        except Exception:
            raise speech.VoiceError("Amazon Transcribe disconnected. Please reconnect.") from None
        raise speech.VoiceError("Transcription ended. Please reconnect.")


def polly_client():
    endpoint = cloud.session().client("polly", config=Config(connect_timeout=4, read_timeout=12,
                                                            retries={"max_attempts": 1}))
    with contextlib.suppress(Exception):
        endpoint.describe_voices(LanguageCode="hi-IN")
    return endpoint


async def polly_audio(client, text):
    result = await asyncio.to_thread(
        client.synthesize_speech, Text=text, LanguageCode="hi-IN", VoiceId="Kajal", Engine="neural",
        OutputFormat="pcm", SampleRate="16000")
    converter = av.AudioResampler(format="s16", layout="mono", rate=24000)
    with contextlib.closing(result["AudioStream"]) as body:
        while True:
            chunk = await asyncio.to_thread(body.read, 3200)
            if not chunk:
                break
            frame = av.AudioFrame.from_ndarray(np.frombuffer(chunk, np.int16)[None, :],
                                              format="s16", layout="mono")
            frame.sample_rate = 16000
            for output in converter.resample(frame):
                yield output.to_ndarray().tobytes()
        for output in converter.resample(None):
            yield output.to_ndarray().tobytes()
