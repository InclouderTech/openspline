"""Long-lived Pipecat graph for an interruptible Hindi conversation."""

import asyncio
import base64
import contextlib
import json
import os
import re
import time
from datetime import datetime, timezone

import aiohttp
import av
import edge_tts
import numpy as np
from botocore.config import Config

import cloud
import speech
import aws_speech
from pipecat.frames.frames import (InputAudioRawFrame, InterruptionFrame, TranscriptionFrame,
                                  TTSAudioRawFrame, TTSSpeakFrame, TTSStoppedFrame)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineParams, PipelineTask
from pipecat.processors.frame_processor import FrameProcessor
from pipecat.transcriptions.language import Language

STT_URL = "wss://api.cartesia.ai/stt/turns/websocket"
MODEL = "apac.amazon.nova-micro-v1:0"
STT_PARAMS = dict(model="ink-2", encoding="pcm_s16le", sample_rate="16000",
                  cartesia_version=speech.VERSION, turn_start_threshold="0.7",
                  turn_eager_end_threshold="0.6", turn_end_threshold="0.4",
                  turn_end_timeout_ms="4500")


def bedrock_client():
    session = cloud.session()
    config = Config(connect_timeout=4, read_timeout=12, retries={"max_attempts": 1})
    expected = os.getenv("STUDIO_ACCOUNT")
    if expected and session.client("sts", config=config).get_caller_identity()["Account"] != expected:
        raise ValueError("The AWS account differs from the configured account.")
    endpoint = session.client("bedrock-runtime", config=config)
    # Resolve the regional endpoint and open TLS while the call connects.
    with contextlib.suppress(Exception):
        endpoint.count_tokens(modelId=MODEL, input={"converse": {
            "messages": [message("user", "नमस्ते")]}})
    return endpoint


def message(role, text):
    return {"role": role, "content": [{"text": text}]}


def question_key(text):
    """Allow a final Hindi copula omitted from a tentative question."""
    text = text.rstrip(" ।!?.,")
    if re.search(r"(?:^|\s)(?:क्या|कब|कहाँ|कैसे|कैसी|कितने|कौन|किस|क्यों)(?:\s|$)", text):
        return re.sub(r"\s+हैं?$", "", text)
    return text


class Reply:
    """Start on a tentative end of speech. Emit nothing until the user actually stops."""

    def __init__(self, call, text, *, tentative=False):
        self.text = text
        self.queue = asyncio.Queue()
        self.started = time.monotonic()
        self.first = None
        self.cancelled = False
        self.preview = self.preview_text = None
        if tentative and hasattr(call.polly, "prepare") and hasattr(call.avatar, "prefetch"):
            self.prepare = lambda part: call.polly.prepare(part, call.avatar)
        else:
            self.prepare = None
        self.task = asyncio.create_task(asyncio.to_thread(
            self.run, call.model, call.name, call.history.copy(), asyncio.get_running_loop()
        ))

    def cancel(self):
        self.cancelled = True
        self.task.cancel()
        if self.preview:
            self.preview.cancel()

    def enqueue(self, value):
        if self.cancelled:
            return
        if self.prepare and self.preview is None and isinstance(value, str):
            self.preview_text = value
            self.preview = asyncio.create_task(self.prepare(value))
            self.prepare = None
        self.queue.put_nowait(value)

    def run(self, model, name, history, loop):
        def put(value):
            if not self.cancelled:
                loop.call_soon_threadsafe(self.enqueue, value)
        try:
            prompt = (
                f"आप {name} हैं, एक एआई सहायक। यह एक फ़ोन कॉल है। "
                "सवाल का सीधा जवाब बोलचाल की हिंदी में दीजिए। केवल एक या दो छोटे वाक्य बोलिए। "
                "अपने लिए स्त्रीलिंग का प्रयोग करें। हर उत्तर में नाम दोहराने या जी जोड़ने की ज़रूरत नहीं है। "
                "बिना भूमिका के वही कहिए जो पूछा गया है। केवल देवनागरी, कोई इमोजी या मार्कडाउन नहीं। "
                "कॉल के बाहर कोई काम करने का दावा मत कीजिए।"
            )
            result = model.converse_stream(
                modelId=MODEL, system=[{"text": prompt}],
                messages=history + [message("user", self.text)],
                inferenceConfig={"maxTokens": 160, "temperature": 0.35})
            pending = ""
            first_phrase = getattr(model, "stream_phrases", False)
            first_words = getattr(model, "first_words", 2)
            with contextlib.closing(result["stream"]) as stream:
                for event in stream:
                    if self.cancelled:
                        return
                    delta = event.get("contentBlockDelta", {}).get("delta", {}).get("text", "")
                    if not delta:
                        continue
                    if self.first is None:
                        self.first = time.monotonic()
                    pending += delta
                    if (first_phrase and pending[-1:].isspace() and len(pending.split()) >= first_words and len(pending.strip()) >= 7
                            or getattr(model,"stream_phrases",False) and pending[-1:].isspace() and len(pending.split()) >= 6
                            or len(pending.strip()) > 3 and re.search(r"[।!?]\s*$", pending)
                            or len(pending) >= 32 and re.search(r"[,，:]\s*$", pending)):
                        put(pending.strip())
                        first_phrase = False
                        pending = ""
                if pending.strip():
                    put(pending.strip())
            put(None)
        except Exception:
            put(False)


async def sonic(http, text, voice, *, continuity=None):
    """Forward the first SSE audio chunk as soon as Cartesia returns it."""
    payload = dict(model_id="sonic-3.6", transcript=text, voice=voice, language="hi",
                   output_format=dict(container="raw", encoding="pcm_s16le", sample_rate=24000))
    if continuity is not None:
        payload["include_history"] = True
        if token := continuity.pop("history", None):
            payload["history"] = token
    async with http.post(speech.API + "/tts/sse", json=payload, allow_redirects=False) as response:
        if response.status != 200:
            raise speech.VoiceError(f"Cartesia returned HTTP {response.status}. Check the key, credits and voice ID.")
        tail = b""
        async for line in response.content:
            if not line.startswith(b"data:"):
                continue
            data = line[5:].strip()
            if data == b"[DONE]":
                break
            obj = json.loads(data)
            if obj.get("type") == "error" or obj.get("status_code", 200) >= 400:
                raise speech.VoiceError("Cartesia could not synthesize this reply. Check your voice ID.")
            if obj.get("data"):
                raw = tail + base64.b64decode(obj["data"], validate=True)
                even = len(raw) - len(raw) % 2
                tail = raw[even:]
                if even:
                    yield raw[:even]
            if obj.get("done") or obj.get("type") == "done":
                if continuity is not None and obj.get("history"):
                    continuity["history"] = obj["history"]
                break


async def preview_chunks(text):
    source = edge_tts.Communicate(text, "hi-IN-SwaraNeural", rate="+8%")
    codec = av.CodecContext.create("mp3", "r")
    resampler = av.AudioResampler(format="s16", layout="mono", rate=24000)

    def decode(chunk):
        for packet in codec.parse(chunk):
            for frame in codec.decode(packet):
                for mono in resampler.resample(frame):
                    yield mono.to_ndarray().tobytes()

    async for event in source.stream():
        if event["type"] == "audio":
            for data in decode(event["data"]):
                yield data
    for data in decode(b""):
        yield data
    for frame in codec.decode(None):
        for mono in resampler.resample(frame):
            yield mono.to_ndarray().tobytes()
    for mono in resampler.resample(None):
        yield mono.to_ndarray().tobytes()


class Stage(FrameProcessor):
    def __init__(self, call):
        super().__init__()
        self.call = call

    async def emit(self, frame, seq):
        if self.call.seq == seq:
            frame.metadata["seq"] = seq
            await self.push_frame(frame)


class Microphone(Stage):
    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, InputAudioRawFrame):
            if self.call.stt:
                await self.call.stt.send_bytes(frame.audio)
                if self.call.polly:
                    await self.call.stt.consider_pause(self.call, frame.audio)
        else:
            await self.push_frame(frame, direction)


class HindiAgent(Stage):
    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if not isinstance(frame, TranscriptionFrame):
            return await self.push_frame(frame, direction)
        call, seq = self.call, frame.metadata["seq"]
        if seq != call.seq:
            return
        answer = call.reply
        parts = []
        try:
            while True:
                part = await asyncio.wait_for(answer.queue.get(), timeout=16)
                if call.seq != seq:
                    return
                if part is False:
                    raise RuntimeError("Nova failed")
                if part is None:
                    break
                parts.append(part)
                await call.send("answer", text=" ".join(parts),
                                model_ms=round(1000 * (answer.first - answer.started)))
                await self.emit(TTSSpeakFrame(text=part), seq)
            if not parts:
                raise RuntimeError("Empty answer")
            call.pending = [message("user", frame.text), message("assistant", " ".join(parts))]
            await self.emit(TTSStoppedFrame(), seq)
        except Exception:
            await call.fail_turn(seq, "The assistant could not answer. Please try again.")


class HindiVoice(Stage):
    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if not isinstance(frame, TTSSpeakFrame):
            return await self.push_frame(frame, direction)
        call, seq = self.call, frame.metadata["seq"]
        if call.seq != seq:
            return
        try:
            if hasattr(call.polly, "speak_local"):
                draft = None
                if call.reply and call.reply.preview_text == frame.text:
                    draft, call.reply.preview = call.reply.preview, None
                stream = call.polly.speak_local(frame.text, draft)
            elif call.polly:
                stream = aws_speech.polly_audio(call.polly, frame.text)
            elif call.cartesia:
                stream = sonic(call.http, frame.text, call.voice)
            else:
                stream = preview_chunks(frame.text)
            start = time.monotonic()
            sent = False
            preroll = b""
            async for pcm in stream:
                if call.seq != seq:
                    return
                if not sent and call.first_audio is None:
                    # Drop leading silence but keep 20 ms before the first audible sample.
                    samples = np.frombuffer(pcm, dtype="<i2")
                    indices = np.flatnonzero((samples > 100) | (samples < -100))
                    if not len(indices):
                        preroll = (preroll + pcm)[-960:]
                        continue
                    cut = 2 * int(indices[0]) + len(preroll)
                    pcm = (preroll + pcm)[max(0, cut - 960):]
                    call.first_audio = time.monotonic()
                    await call.send("audio_start", tts_ms=round(1000 * (call.first_audio - start)),
                                    server_ms=round(1000 * (call.first_audio - call.final_at)))
                sent = True
                for offset in range(0, len(pcm), 4800):
                    await self.emit(TTSAudioRawFrame(audio=pcm[offset:offset+4800],
                                                    sample_rate=24000, num_channels=1), seq)
            if not sent:
                raise speech.VoiceError("The voice service returned no audio.")
        except speech.VoiceError as e:
            await call.fail_turn(seq, str(e))
        except Exception:
            await call.fail_turn(seq, "Speech streaming failed. Please try again.")


class Playback(Stage):
    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if not isinstance(frame, (TTSAudioRawFrame, TTSStoppedFrame)):
            return await self.push_frame(frame, direction)
        call, seq = self.call, frame.metadata["seq"]
        if call.seq != seq:
            return
        try:
            if isinstance(frame, TTSAudioRawFrame):
                if call.avatar:
                    await call.avatar.send_audio(frame.audio, sample_rate=frame.sample_rate)
                else:
                    await call.socket.send_bytes(frame.audio)
            else:
                if call.avatar:
                    await call.avatar.end_turn()
                if call.seq == seq:
                    call.history = (call.history + call.pending)[-10:]
                    call.pending = []
                    call.generating = False
                    await call.send("complete")
        except Exception:
            await call.fail_turn(seq, "Playback was interrupted. Reconnect or try voice only.")


class Conversation:
    def __init__(self, socket, name, avatar, http, voice, model, stt, polly=None):
        self.socket, self.name, self.avatar = socket, name, avatar
        self.http, self.voice, self.model, self.stt = http, voice, model, stt
        self.cartesia = bool(voice)
        self.polly = polly
        self.seq = 0
        self.reply = None
        self.generating = False
        self.history, self.pending = [], []
        self.first_audio = self.final_at = None
        self.last_input = time.monotonic()
        self.turn_lock = asyncio.Lock()
        graph = Pipeline([Microphone(self), HindiAgent(self), HindiVoice(self), Playback(self)])
        self.pipeline = PipelineTask(graph, params=PipelineParams(
            audio_in_sample_rate=16000, audio_out_sample_rate=24000),
            enable_rtvi=False, enable_turn_tracking=False, idle_timeout_secs=None)

    async def send(self, kind, **data):
        await self.socket.send_json(dict(type=kind, seq=self.seq, **data))

    def abort_reply(self):
        if self.reply:
            self.reply.cancel()
            self.reply = None

    async def interrupt(self):
        self.seq += 1
        self.abort_reply()
        self.pending = []
        await self.send("interrupt")
        generating = self.generating
        if generating:
            self.generating = False
            await self.pipeline.queue_frame(InterruptionFrame())
        if self.avatar and (getattr(self.socket, "duplex", False) or generating):
            await self.avatar.interrupt()

    async def fail_turn(self, seq, detail):
        if self.seq == seq:
            self.seq += 1
            self.generating = False
            self.abort_reply()
            self.pending = []
            if self.avatar:
                with contextlib.suppress(Exception):
                    await self.avatar.interrupt()
            await self.send("turn_error", text=detail)

    async def input_event(self, kind, text=""):
        async with self.turn_lock:
            self.last_input = time.monotonic()
            text = text.strip()[:900]
            if kind in ("typed", "turn.start", "turn.resume", "interrupt"):
                await self.interrupt()
                if kind != "typed":
                    return
            if kind == "turn.update":
                await self.send("partial", text=text)
            if not text:
                return
            if kind in ("turn.eager_end", "turn.end", "typed"):
                if not self.reply or question_key(self.reply.text) != question_key(text):
                    self.abort_reply()
                    self.reply = Reply(self, text, tentative=kind=="turn.eager_end")
                if kind != "turn.eager_end":
                    self.generating = True
                    self.first_audio = None
                    self.final_at = time.monotonic()
                    await self.send("question", text=text, typed=kind == "typed")
                    frame = TranscriptionFrame(text=text, user_id="owner",
                        timestamp=datetime.now(timezone.utc).isoformat(), language=Language.HI,
                        finalized=True)
                    frame.metadata["seq"] = self.seq
                    await self.pipeline.queue_frame(frame)

    async def listen(self):
        if self.polly:
            return await self.stt.listen(self)
        async for event in self.stt:
            if event.type != aiohttp.WSMsgType.TEXT:
                break
            obj = json.loads(event.data)
            kind = obj.get("type", "")
            if kind == "error":
                raise speech.VoiceError("Cartesia could not transcribe. Check STT access or use keyboard input.")
            if kind.startswith("turn."):
                await self.input_event(kind, obj.get("transcript") or "")
        raise speech.VoiceError("Cartesia closed the transcription stream. Please reconnect.")

    async def receive(self):
        while True:
            event = await self.socket.receive()
            if event["type"] == "websocket.disconnect":
                return
            raw = event.get("bytes")
            if raw is not None:
                if not self.stt or not raw or len(raw) > 6400 or len(raw) % 2:
                    return
                await self.pipeline.queue_frame(InputAudioRawFrame(audio=raw, sample_rate=16000,
                                                                  num_channels=1))
            else:
                data = json.loads(event["text"])
                kind = data.get("type")
                if kind == "end":
                    return
                if kind == "interrupt":
                    await self.input_event(kind)
                if kind == "text" and isinstance(data.get("text"), str):
                    await self.input_event("typed", data["text"][:360])

    async def run(self, allowed):
        async def watch():
            while True:
                await asyncio.sleep(2)
                if not allowed():
                    raise speech.VoiceError("Session expired. Please sign in again.")
                if time.monotonic() - self.last_input > 180:
                    raise speech.VoiceError("Call ended after three minutes without speech.")
        runner = PipelineRunner(handle_sigint=False, handle_sigterm=False, force_gc=False)
        pipe = asyncio.create_task(runner.run(self.pipeline))
        others = [asyncio.create_task(self.receive()), asyncio.create_task(watch())]
        listener = asyncio.create_task(self.listen()) if self.stt else None
        if listener:
            others.append(listener)
        try:
            await self.send("ready")
            done, _ = await asyncio.wait([pipe, *others], return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            self.abort_reply()
            await self.pipeline.cancel()
            if self.polly and listener and not listener.done():
                # The AWS CRT consumes a pending read future during shutdown.
                # Let it finish before cancelling the Python reader.
                await self.stt.close()
                await asyncio.wait([listener], timeout=2)
            for task in others:
                task.cancel()
            await asyncio.gather(*others, return_exceptions=True)
            self.abort_reply()
            try:
                await asyncio.wait_for(pipe, 4)
            except asyncio.TimeoutError:
                pass
