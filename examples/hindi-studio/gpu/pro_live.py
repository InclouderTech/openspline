"""Stateful Pro video generation for interactive 24 kHz Pipecat audio."""

import base64
import io
import time
from pathlib import Path

import av
import numpy as np


def encode(frames, fps):
    """Independent H.264 groups keep the private transfer small and interruptible."""
    stream = io.BytesIO()
    with av.open(stream, mode="w", format="h264") as mux:
        video = mux.add_stream("libx264", rate=fps)
        video.height, video.width = frames[0].shape[:2]
        video.pix_fmt = "yuv420p"
        video.options = {"crf": "17", "preset": "veryfast", "tune": "zerolatency"}
        for rgb in frames:
            mux.mux(video.encode(av.VideoFrame.from_ndarray(rgb, format="rgb24")))
        mux.mux(video.encode())
    return stream.getvalue()


class ProLive:
    def __init__(self, engine):
        self.engine = engine
        self.defaults = dict(engine.inf.infer_params)
        self.bounds = engine.start, engine.end
        self.active = False

    def close(self):
        self.engine.inf.infer_params.update(self.defaults)
        self.engine.start, self.engine.end = self.bounds
        self.active = False
        self.history = None

    def setup(self, job):
        import torch

        self.close()
        engine = self.engine
        size = job.get("size", 512)
        block = job.get("block", 16)
        allowed = (8, 12, 16, 20, 28) if job.get("local") else (16, 20, 28)
        if size not in (320, 352, 384, 416, 448, 512) or block not in allowed:
            raise ValueError("Unsupported live profile")
        frames = engine.motion + block
        params = engine.inf.infer_params
        params.update(width=size, height=size, frame_num=frames)
        engine.start = engine.end - frames
        portrait = Path("face.png")
        try:
            portrait.write_bytes(base64.b64decode(job["face"], validate=True))
            engine.prepare(str(portrait.resolve()), seed=0)
        finally:
            portrait.unlink(missing_ok=True)
        self.history = np.zeros(engine.cache_samples, dtype=np.float32)
        engine.infer(self.history)
        start = time.perf_counter()
        batch = engine.infer(self.history)
        duration = time.perf_counter() - start
        if len(batch) != block:
            raise ValueError("Unexpected live frame count")
        # Leave time for compression, transfer and browser playback between blocks.
        overhead = 0.055 if job.get("local") else 0.55
        target = min(job.get("max_fps", 16), block / (duration * 1.06 + overhead))
        self.fps = max((n for n in (25, 24, 22, 20, 18, 16, 15, 14, 12, 10, 9, 8, 7, 6, 5)
                        if n <= target), default=4)
        params["tgt_fps"] = self.fps
        engine.end = int(self.fps * engine.cache_samples / 16000)
        engine.start = engine.end - frames
        self.samples = round(block * 16000 / self.fps)
        self.active = True
        return dict(gpu=torch.cuda.get_device_name(0), fps=self.fps, block=block,
                    width=size, seconds=duration)

    def chunk(self, job):
        from scipy.signal import resample_poly

        if not self.active:
            raise RuntimeError("Start a session first")
        raw = base64.b64decode(job["audio"], validate=True)
        pcm = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768
        x = resample_poly(pcm, 2, 3)[:self.samples]
        self.history = np.concatenate((self.history[self.samples:], np.pad(x, (0, self.samples-len(x)))))
        return encode(self.engine.infer(self.history), self.fps)
