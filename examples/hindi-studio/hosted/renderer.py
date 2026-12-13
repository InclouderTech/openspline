"""One GPU process with one active portrait. Only a local Unix socket carries audio."""

import base64
import json
import os
import socket
import struct
from pathlib import Path

import numpy as np

from openspline_server.native import environment
from openspline_server.worker import GPUEngine
from pro_live import ProLive
from listening import listening_frames


class Realtime(ProLive):
    def __init__(self, quality):
        engine = GPUEngine(dict(quality=quality, model_dir="models/avatar",
                                audio_model_dir="models/audio"), world_size=1)
        super().__init__(engine)
        self.quality = quality

    def start(self, face, quick=False):
        portrait = Path(face + ".png")
        if face not in ("asha", "maya") or not portrait.is_file():
            raise ValueError("Invalid portrait")
        self.close()
        self.rest_motion = None
        # Lite and Pro share upstream module globals. Restore the model's own
        # stride before preparing a portrait, keeping both at native resolution.
        image = base64.b64encode(portrait.read_bytes()).decode()
        for block in ((8, 12, 16) if quick else (16,)):
            try:
                opts = self.setup(dict(face=image, size=512, block=block, max_fps=25, local=True))
            except (RuntimeError, ValueError) as exc:
                if block == 16:
                    raise
                print("Warm-up failed", block, type(exc).__name__, flush=True)
                continue
            print("Warm-up", block, round(opts["seconds"],3), opts["fps"], flush=True)
            if opts["fps"] >= 20 or (os.getenv("ONLY_LITE") and opts["fps"] >= 16):
                break
        self.listening = listening_frames(portrait, opts["block"], opts["fps"])
        return opts

    def render(self, pcm, opening=False):
        from scipy.signal import resample_poly

        # Only the explicit silent preroll may use cached Pro motion. On the
        # first speech request discard it, including across interruptions.
        if self.listening is not None:
            if not opening and not any(pcm):
                idle = next(self.listening, None)
                if idle is not None:
                    return memoryview(idle).cast("B")
            self.listening = None
        audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
        x = resample_poly(audio, 2, 3)[:self.samples]
        pipeline = self.engine.pipeline
        if opening:
            # A cancelled draft or barge-in must not influence the next face.
            if self.rest_motion is None:
                self.rest_motion = pipeline.latent_motion_frames.clone()
            pipeline.latent_motion_frames = self.rest_motion.clone()
            self.history.fill(0)
        self.history = np.concatenate((self.history[self.samples:], np.pad(x, (0, self.samples-len(x)))))
        # Keep all four denoising passes, including the first visible syllable.
        return self.engine.infer(self.history).tobytes()


def run():
    environment(Path.cwd())
    import torch

    engines = {}
    for name, quality in (("fast", "low"), ("pro", "high")):
        if name == "pro" and os.getenv("ONLY_LITE"):
            continue
        model = Realtime(quality)
        model.close()
        engines[name] = model
    path = Path(os.environ.get("HINDI_RENDER_SOCKET","gpu.sock"))
    path.unlink(missing_ok=True)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(str(path))
        server.listen(1)
        while True:
            conn, _ = server.accept()
            model = None
            try:
                with conn, conn.makefile("rb") as f:
                    opts = json.loads(f.readline(512))
                    quick = opts["model"]=="quick"
                    model = engines["fast" if quick else opts["model"]]
                    info = model.start(opts["face"], quick)
                    conn.sendall(json.dumps(info).encode() + b"\n")
                    while header := f.read(4):
                        n, = struct.unpack("<I", header)
                        opening, n = bool(n & (1 << 31)), n & 0x7fffffff
                        if not 0 < n <= 192000 or n % 2:
                            raise ValueError("Bad audio size")
                        pcm = f.read(n)
                        if len(pcm) != n:
                            break
                        rgb = model.render(pcm, opening)
                        conn.sendall(struct.pack("<I", len(rgb)))
                        conn.sendall(rgb)
            except Exception as exc:
                print("GPU session closed", type(exc).__name__, flush=True)
            finally:
                if model:
                    model.close()
                torch.cuda.empty_cache()


if __name__ == "__main__":
    run()
