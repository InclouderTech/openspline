"""Pipecat pipeline for buffered Hindi turns, in 24 kHz mono."""

import asyncio
import io
import re
import wave

import aiohttp
import av
import edge_tts
from loguru import logger

logger.remove()  # Suppress prompt and frame debug logs in the local UI process.
from pipecat.frames.frames import EndFrame, TTSAudioRawFrame, TTSSpeakFrame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineParams, PipelineTask
from pipecat.processors.frame_processor import FrameProcessor

API = "https://api.cartesia.ai"
VERSION = "2026-08-14"
RATE = 24000


class VoiceError(Exception):
    pass


async def choose_voice(http, voice):
    if voice:
        if not re.fullmatch(r"[a-zA-Z0-9_-]{3,100}", voice):
            raise VoiceError("Check your Cartesia voice ID.")
        return voice
    params = dict(language="hi", gender="feminine", limit=100)
    async with http.get(API + "/voices", params=params, allow_redirects=False) as r:
        if r.status != 200:
            raise VoiceError(f"Cartesia voice lookup returned HTTP {r.status}. Check the key or set a voice ID.")
        voices = (await r.json()).get("data", [])
    voices = [v for v in voices if v.get("status", "active") == "active"]
    for v in voices:
        if any(a.get("is_native") and a.get("locale", "").lower().startswith("hi")
               for a in v.get("accents") or []):
            return v["id"]
    for v in voices:
        if v.get("language") == "hi":
            return v["id"]
    if voices:
        return voices[0]["id"]
    raise VoiceError("Set a Hindi voice ID under Voice settings.")


async def cartesia(text, key, voice):
    headers = {"Authorization": f"Bearer {key}", "Cartesia-Version": VERSION}
    async with aiohttp.ClientSession(headers=headers, timeout=aiohttp.ClientTimeout(total=40)) as http:
        body = dict(model_id="sonic-3.6", transcript=text, language="hi",
                    voice=await choose_voice(http, voice),
                    output_format=dict(container="raw", encoding="pcm_s16le", sample_rate=RATE))
        async with http.post(API + "/tts/bytes", json=body, allow_redirects=False) as r:
            if r.status != 200:
                raise VoiceError(f"Cartesia returned HTTP {r.status}. Check your key, credits and voice ID.")
            return await r.read()


def decode(data):
    with av.open(io.BytesIO(data)) as source:
        conv = av.AudioResampler(format="s16", layout="mono", rate=RATE)
        chunks = [part.to_ndarray().tobytes() for frame in source.decode(audio=0)
                  for part in conv.resample(frame)]
        chunks.extend(part.to_ndarray().tobytes() for part in conv.resample(None))
        return b"".join(chunks)


async def preview(text):
    synth = edge_tts.Communicate(text, "hi-IN-SwaraNeural", rate="+8%")
    chunks = [item["data"] async for item in synth.stream() if item["type"] == "audio"]
    return decode(b"".join(chunks))


class HindiSpeech(FrameProcessor):
    """Use the current Cartesia API's string voice ID and bearer authentication."""

    def __init__(self, provider):
        super().__init__()
        self.provider = provider
        self.error = None

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if not isinstance(frame, TTSSpeakFrame):
            return await self.push_frame(frame, direction)
        try:
            pcm = await asyncio.wait_for(self.provider(frame.text), timeout=45)
            if not pcm or len(pcm) % 2:
                raise VoiceError("No valid speech was returned.")
            if len(pcm) > RATE * 60:
                raise VoiceError("Speech exceeds 30 seconds. Please shorten your message.")
            for i in range(0, len(pcm), 4800):
                await self.push_frame(TTSAudioRawFrame(audio=pcm[i:i + 4800],
                                                     sample_rate=RATE, num_channels=1), direction)
        except VoiceError as error:
            self.error = error
        except Exception:
            self.error = VoiceError("Speech request failed. Check your connection or voice settings.")


class TurnAudio(FrameProcessor):
    def __init__(self):
        super().__init__()
        self.pcm = bytearray()

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, TTSAudioRawFrame):
            self.pcm.extend(frame.audio)
        else:
            await self.push_frame(frame, direction)


async def synthesize(text, provider):
    speech, output = HindiSpeech(provider), TurnAudio()
    task = PipelineTask(Pipeline([speech, output]), params=PipelineParams(audio_out_sample_rate=RATE),
                        enable_rtvi=False, enable_turn_tracking=False, idle_timeout_secs=None)
    runner = PipelineRunner(handle_sigint=False, handle_sigterm=False)
    await task.queue_frames([TTSSpeakFrame(text=text), EndFrame()])
    await asyncio.wait_for(runner.run(task), timeout=55)
    if speech.error:
        raise speech.error
    if not output.pcm:
        raise VoiceError("Pipecat returned an empty turn.")
    data = io.BytesIO()
    with wave.open(data, "wb") as stream:
        stream.setparams((1, 2, RATE, 0, "NONE", ""))
        stream.writeframes(output.pcm)
    return data.getvalue()
