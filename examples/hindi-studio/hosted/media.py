"""Continuous, interruptible WebRTC playout with one clock for audio and video."""

import asyncio
import json
import struct
import time
from collections import deque
from fractions import Fraction

import av
import numpy as np
from aiortc import MediaStreamTrack
from PIL import Image, ImageOps


class Playout:
    def __init__(self, face):
        self.origin = time.monotonic()
        self.audio = deque()
        self.video = deque()
        self.last = 0
        self.frame = np.asarray(ImageOps.fit(Image.open(face + ".png").convert("RGB"), (512, 512)))
        self.fps = 25
        self.epoch = 0
        self.onset = False
        self.on_play = None
        self.idle = []
        self.idle_start = None

    def clear(self):
        self.audio.clear()
        self.video.clear()
        self.last = 0
        self.epoch += 1
        self.onset = False

    def push(self, pcm, frames, fps):
        start = max(self.last, time.monotonic() + 0.008)
        samples = np.frombuffer(pcm, dtype="<i2")
        pts = round((start - self.origin) * 24000)
        self.audio.append((pts, samples))
        for i, frame in enumerate(frames):
            if i / fps < len(samples) / 24000:
                self.video.append((start + i / fps, frame))
        self.last = start + len(samples) / 24000

    def sound(self, pts):
        out = np.zeros((1, 480), dtype=np.int16)
        while self.audio:
            first, samples = self.audio[0]
            start, end = max(pts, first), min(pts + 480, first + len(samples))
            if end > start:
                out[0, start-pts:end-pts] = samples[start-first:end-first]
            if first + len(samples) > pts + 480:
                break
            self.audio.popleft()
        if self.onset and self.on_play and (out.max() > 150 or out.min() < -150):
            self.onset = False
            self.on_play()
        return out

    def picture(self, now):
        while self.video and self.video[0][0] <= now:
            self.frame = self.video.popleft()[1]
            self.idle_start = None
        if self.idle and now >= self.last and not self.video:
            if self.idle_start is None:
                # Resume listening at the nearest pose, without holding an open mouth.
                target = self.frame[64:400:16,96:416:16].astype(np.int16)
                errors = [np.abs(f[64:400:16,96:416:16] - target).mean() for f in self.idle]
                self.idle_start = now - int(np.argmin(errors)) / self.fps
            self.frame = self.idle[round((now-self.idle_start)*self.fps) % len(self.idle)]
        return self.frame


class AudioOut(MediaStreamTrack):
    kind = "audio"

    def __init__(self, line):
        super().__init__()
        self.line, self.tick = line, 0

    async def recv(self):
        clock = self.line
        self.tick = max(self.tick, int((time.monotonic()-clock.origin)*50))
        await asyncio.sleep(max(0, clock.origin + self.tick/50 - time.monotonic()))
        pts = self.tick * 480
        self.tick += 1
        frame = av.AudioFrame.from_ndarray(clock.sound(pts), format="s16", layout="mono")
        frame.pts, frame.sample_rate, frame.time_base = pts, 24000, Fraction(1, 24000)
        return frame


class VideoOut(MediaStreamTrack):
    kind = "video"

    def __init__(self, line):
        super().__init__()
        self.line, self.tick = line, 0
        self.filter = None

    async def recv(self):
        clock = self.line
        self.tick = max(self.tick, int((time.monotonic()-clock.origin)*25))
        await asyncio.sleep(max(0, clock.origin + self.tick/25 - time.monotonic()))
        frame = av.VideoFrame.from_ndarray(clock.picture(time.monotonic()), format="rgb24").reformat(format="yuv420p")
        frame.pts, frame.time_base = self.tick * 3600, Fraction(1, 90000)
        if self.filter is None:
            self.filter = av.filter.Graph()
            self.filter.link_nodes(self.filter.add_buffer(template=frame),
                                   self.filter.add("unsharp","7:7:0.65:5:5:0"),
                                   self.filter.add("buffersink"))
            self.filter.configure()
        self.filter.push(frame)
        frame = self.filter.pull()
        frame.pts,frame.time_base = self.tick*3600,Fraction(1,90000)
        self.tick += 1
        return frame


class GPU:
    def __init__(self, line):
        self.line = line
        self.buf = bytearray()
        self.lock = asyncio.Lock()
        self.writer = None
        self.prediction = None
        self.opening = False
        self.lead = 0

    async def start(self, face, model):
        self.reader, self.writer = await asyncio.open_unix_connection("gpu.sock", limit=2**17)
        self.writer.write(json.dumps(dict(face=face, model=model)).encode()+b"\n")
        await self.writer.drain()
        info = json.loads(await asyncio.wait_for(self.reader.readline(), 55))
        self.line.fps = self.fps = info["fps"]
        self.size = round(info["block"] * 24000 / self.fps) * 2
        self.count = info["block"]
        # Allow 480 ms for the next block at 25 fps. Render the initial four
        # frames as silent context instead of waiting for more spoken words.
        if model == "fast" and self.count == 16 and self.fps == 25 and info["seconds"] < .38:
            self.lead = 4
        # Use successive generated frames for a longer, forward-only listening loop.
        for _ in range(max(1, round(2.6*self.fps/self.count))):
            self.line.idle.extend(await self.render(bytes(self.size)))
        self.opening = True
        return info

    async def render(self, pcm, *, opening=False):
        async with self.lock:
            self.writer.write(struct.pack("<I", len(pcm) | (int(opening)<<31)) + pcm)
            await self.writer.drain()
            n, = struct.unpack("<I", await asyncio.wait_for(self.reader.readexactly(4), 14))
            if n != self.count * 512 * 512 * 3:
                raise ValueError("Unexpected renderer output")
            data = await asyncio.wait_for(self.reader.readexactly(n), 5)
            return np.frombuffer(data, np.uint8).reshape(self.count, 512, 512, 3)

    def opening_size(self):
        return self.size - self.lead * (self.size // self.count) if self.lead else self.size

    def prefetch(self, audio):
        size = self.opening_size()
        if len(audio)<size or self.lock.locked():
            return
        pcm = audio[:size].rjust(self.size, b"\x00")
        preview = asyncio.create_task(self.render(pcm, opening=True))
        preview.add_done_callback(lambda t: None if t.cancelled() else t.exception())
        self.prediction = (self.line.epoch, pcm, preview)

    async def flush(self):
        token = self.line.epoch
        skip = self.lead if self.opening else 0
        size = self.opening_size() if skip else self.size
        pcm = bytes(self.buf[:size])
        del self.buf[:size]
        render_audio = bytes(self.size-size) + pcm
        # Shield a GPU request until its reply is consumed, even on barge-in.
        predicted, self.prediction = self.prediction, None
        if predicted and predicted[:2]==(token, render_audio):
            frames = await asyncio.shield(predicted[2])
        else:
            frames = await asyncio.shield(self.render(render_audio, opening=self.opening))
        if token == self.line.epoch:
            self.opening = False
            self.line.push(pcm, frames[skip:], self.fps)

    async def send_audio(self, audio, sample_rate):
        if sample_rate != 24000:
            raise ValueError("Expected 24 kHz PCM")
        self.buf.extend(audio)
        while len(self.buf) >= (self.opening_size() if self.opening else self.size):
            await self.flush()

    async def end_turn(self):
        if self.buf:
            await self.flush()
        self.opening = True

    async def interrupt(self):
        self.opening = True
        self.prediction = None
        self.buf.clear()
        self.line.clear()

    async def close(self):
        if self.writer:
            self.writer.close()
            await self.writer.wait_closed()


class Transport:
    duplex = True

    def __init__(self, channel, line):
        self.channel, self.line = channel, line
        self.inbox = asyncio.Queue(180)
        self.final_at = self.utterance_at = None
        self.active = False
        self.energy = 0
        self.line.on_play = self.played

    def emit(self, **payload):
        if self.channel.readyState == "open":
            self.channel.send(json.dumps(payload, ensure_ascii=False))

    async def send_json(self, data):
        kind = data["type"]
        if kind == "interrupt":
            self.line.clear()
        elif kind == "question":
            self.final_at = time.monotonic()
            self.line.onset = True
        elif kind == "ready":
            self.active = True
        self.emit(**data)

    def played(self):
        now = time.monotonic()
        self.emit(type="playout", server_ms=round(1000*(now-(self.utterance_at or self.final_at or now))),
                  post_ms=round(1000*(now-(self.final_at or now))))

    def command(self, data):
        if not isinstance(data, str) or len(data) > 2048 or self.inbox.full():
            return
        try:
            msg = json.loads(data)
            if msg["type"] in ("interrupt", "end", "text"):
                if msg["type"] == "text":
                    self.utterance_at = time.monotonic()
                self.inbox.put_nowait(dict(type="websocket.receive", text=data))
        except (ValueError, TypeError, KeyError):
            pass

    async def receive(self):
        return await self.inbox.get()

    async def microphone(self, track):
        converter = av.AudioResampler(format="s16", layout="mono", rate=16000, frame_size=320)
        while True:
            packet = await track.recv()
            for frame in converter.resample(packet):
                if not self.active or self.inbox.full():
                    continue
                pcm = frame.to_ndarray()
                level = np.mean(pcm.astype(np.float32)**2)
                if level > 450**2:
                    self.utterance_at = time.monotonic()
                self.energy = self.energy+1 if level > 650**2 else 0
                if self.energy == 4 and self.line.last > time.monotonic():
                    self.line.clear()
                    self.command('{"type":"interrupt"}')
                self.inbox.put_nowait(dict(type="websocket.receive", bytes=pcm.tobytes()))
