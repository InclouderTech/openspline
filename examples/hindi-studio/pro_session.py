"""Bridge Pipecat to a single private, short-lived Pro engine in Mumbai."""

import asyncio
import base64
import contextlib
import io
import json
import struct
import time
import uuid

import av
from botocore.exceptions import ClientError

import speech


LIVE_SIZE = 512
LIVE_BLOCK = 16


def pictures(data, planar=False):
    """Decode once. Recover a little luma contrast without amplifying chroma noise."""
    graph = None
    frames = []
    with av.open(io.BytesIO(data), format="h264") as demux:
        for frame in demux.decode(video=0):
            if (frame.width, frame.height) != (LIVE_SIZE, LIVE_SIZE):
                raise ValueError("Unexpected Pro frame size")
            if graph is None:
                graph = av.filter.Graph()
                graph.link_nodes(graph.add_buffer(template=frame),
                                 graph.add("unsharp", "5:5:0.45:5:5:0"),
                                 graph.add("buffersink"))
                graph.configure()
            graph.push(frame)
            fmt = "yuv420p" if planar else "rgba"
            frames.append(graph.pull().to_ndarray(format=fmt).tobytes())
    if len(frames) != LIVE_BLOCK:
        raise ValueError("Incomplete Pro video block")
    return frames


class ProSession:
    def __init__(self, ws, gpu, planar=False):
        self.ws, self.gpu = ws, gpu
        self.planar = planar
        self.worker = gpu.current()
        self.etag = None
        self.buffer = bytearray()
        self.epoch = 0

    def exchange(self, op, **params):
        gpu = self.gpu
        if not self.worker or not self.worker.get("live"):
            raise speech.VoiceError("Start AWS Pro in Live call first.")
        with gpu.lock:
            if gpu.current() != self.worker:
                raise speech.VoiceError("The AWS Pro session ended. Start the GPU again.")
            gpu.connect()
            bucket = self.worker["bucket"]
            ident = uuid.uuid4().hex
            request = json.dumps(dict(id=ident, op=op, **params)).encode()
            gpu.s3.put_object(Bucket=bucket, Key="request", Body=request)
            timeout = min(self.worker["start"] + 1800, time.time() + (65 if op == "open" else 15))
            while time.time() < timeout:
                if op == "chunk":
                    opts = {"IfNoneMatch": self.etag} if self.etag else {}
                    try:
                        obj = gpu.s3.get_object(Bucket=bucket, Key="movie", **opts)
                        self.etag = obj["ETag"]
                        blob = obj["Body"].read()
                        if blob.startswith(ident.encode()):
                            if len(blob) == 32:
                                raise RuntimeError("Pro inference failed")
                            return pictures(blob[32:], self.planar)
                    except ClientError as exc:
                        if exc.response["ResponseMetadata"]["HTTPStatusCode"] not in (304, 404):
                            raise
                else:
                    result = json.loads(gpu.read("status") or "{}")
                    if result.get("id") == ident:
                        if result["stage"] == "error":
                            raise speech.VoiceError("Pro could not prepare this portrait. Try another face.")
                        if op == "close":
                            gpu.s3.delete_objects(Bucket=bucket, Delete={
                                "Objects": [{"Key": "request"}, {"Key": "movie"}]})
                        gpu.stage = result["stage"]
                        gpu.progress = result
                        return result
                time.sleep(0.035)
            raise speech.VoiceError("AWS Pro did not respond. Check the GPU and try again.")

    async def open(self, portrait):
        data = await asyncio.to_thread(self.exchange, "open",
                                       face=base64.b64encode(portrait.read_bytes()).decode(),
                                       block=LIVE_BLOCK, size=LIVE_SIZE, max_fps=16)
        if data["width"] != LIVE_SIZE or data["block"] != LIVE_BLOCK:
            raise speech.VoiceError("The worker did not accept the sharp live profile.")
        self.fps = data["fps"]
        self.size = round(data["block"] * 24000 / self.fps) * 2
        return data

    async def send_audio(self, audio, sample_rate):
        if sample_rate != 24000:
            raise ValueError("Expected 24 kHz speech")
        self.buffer.extend(audio)
        while len(self.buffer) >= self.size:
            await self.flush()

    async def flush(self):
        epoch = self.epoch
        pcm = self.buffer[:self.size]
        del self.buffer[:self.size]
        audio = base64.b64encode(pcm).decode()
        frames = await asyncio.to_thread(self.exchange, "chunk", audio=audio)
        # Raw pixels only cross loopback. Keep the WAN transfer H.264. Group up
        # to four frames per packet to bound buffering and allow interruptions.
        for i in range(0, len(frames), 4):
            start = round(i * 24000 / self.fps) * 2
            if epoch != self.epoch or start >= len(pcm):
                break
            part = pcm[start:round((i + 4) * 24000 / self.fps) * 2]
            header = struct.pack("<HHI", LIVE_SIZE, self.fps, len(part))
            await self.ws.send_bytes(b"".join([header, part, *frames[i:i+4]]))

    async def end_turn(self):
        if self.buffer:
            await self.flush()

    async def interrupt(self):
        self.epoch += 1
        self.buffer.clear()


@contextlib.asynccontextmanager
async def pro_video(ws, gpu, portrait, planar=False):
    if gpu.stage not in ("ready", "complete", "streaming", "error"):
        raise speech.VoiceError("Wait until AWS Pro is ready, then start the call.")
    await ws.send_json(dict(type="loading", text="Preparing your avatar on AWS Pro…"))
    avatar = ProSession(ws, gpu, planar)
    try:
        profile = await avatar.open(portrait)
        await ws.send_json(dict(type="pro_ready", fps=profile["fps"], width=profile["width"]))
        yield avatar
    finally:
        with contextlib.suppress(Exception):
            await asyncio.to_thread(avatar.exchange, "close")
