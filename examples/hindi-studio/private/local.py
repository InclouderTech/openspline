"""Local backends for the Hindi Pipecat graph. No provider keys or internet calls."""
import asyncio
import json
import socket
from pathlib import Path

import av
import numpy as np
from piper import PiperVoice
from piper.config import SynthesisConfig

import conversation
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
                        yield {"contentBlockDelta":{"delta":{"text":json.loads(word)}}}
        return {"stream":read()}


class Voice:
    def __init__(self):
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


class LocalCall:
    def __init__(self):
        self.voice = Voice()
        self.model = Language()
        list(self.voice.pcm("नमस्ते।",24000))

    async def __call__(self, transport, avatar, options, connected):
        stt = await HindiGPU.open(streaming=True) if options["mic"] else None
        try:
            call = conversation.Conversation(transport, "आशा" if options["face"]=="asha" else "माया",
                                              avatar, None, None, self.model, stt, self.voice)
            await call.run(connected)
        finally:
            if stt:
                await stt.close()
