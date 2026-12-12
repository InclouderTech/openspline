"""Bridge Pipecat to a single private, short-lived Pro engine in Mumbai."""

import asyncio
import base64
import contextlib
import io
import json
import time
import uuid

import av
from botocore.exceptions import ClientError

import speech


def pictures(data):
    frames = []
    with av.open(io.BytesIO(data), format="h264") as demux:
        for frame in demux.decode(video=0):
            buf = io.BytesIO()
            frame.to_image().save(buf, format="JPEG", quality=92, subsampling=0)
            frames.append(base64.b64encode(buf.getvalue()).decode())
    return frames


class ProSession:
    def __init__(self, ws, gpu):
        self.ws, self.gpu = ws, gpu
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
                            return pictures(blob[32:])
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
                                       block=16, size=352, max_fps=12)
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
        if epoch == self.epoch:
            await self.ws.send_json(dict(type="pro_frames", frames=frames, fps=self.fps, audio=audio))

    async def end_turn(self):
        if self.buffer:
            await self.flush()

    async def interrupt(self):
        self.epoch += 1
        self.buffer.clear()


@contextlib.asynccontextmanager
async def pro_video(ws, gpu, portrait):
    if gpu.stage not in ("ready", "complete", "streaming", "error"):
        raise speech.VoiceError("Wait until AWS Pro is ready, then start the call.")
    await ws.send_json(dict(type="loading", text="Preparing your avatar on AWS Pro…"))
    avatar = ProSession(ws, gpu)
    try:
        profile = await avatar.open(portrait)
        await ws.send_json(dict(type="pro_ready", fps=profile["fps"], width=profile["width"]))
        yield avatar
    finally:
        with contextlib.suppress(Exception):
            await asyncio.to_thread(avatar.exchange, "close")
