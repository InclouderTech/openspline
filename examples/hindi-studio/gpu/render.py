"""Render a full Pro turn with the model's temporal context and audio clock."""

import math
import time
from fractions import Fraction
from pathlib import Path

import av
import numpy as np
from scipy.signal import resample_poly


def load_speech(path):
    # Use the same 48 kHz playback rate and 16 kHz model rate as the server.
    with av.open(str(path)) as source:
        resampler = av.AudioResampler(format="fltp", layout="mono", rate=48000)
        samples = [out.to_ndarray()[0] for frame in source.decode(audio=0)
                   for out in resampler.resample(frame)]
        samples.extend(out.to_ndarray()[0] for out in resampler.resample(None))
    audio = np.concatenate(samples)
    if not np.isfinite(audio).all() or np.abs(audio).max() < 1e-5:
        raise ValueError("The input audio is invalid or silent.")
    return audio


def save_video(path, frames, audio, fps):
    h, w = frames[0].shape[:2]
    step = 48000 // fps
    with av.open(str(path), "w", options={"movflags": "+faststart"}) as container:
        video = container.add_stream("libx264", rate=fps)
        video.width, video.height, video.pix_fmt = w, h, "yuv420p"
        video.options = {"crf": "16", "preset": "medium"}
        sound = container.add_stream("aac", rate=48000)
        sound.layout = "mono"
        sound.bit_rate = 96000
        for i, rgb in enumerate(frames):
            v = av.VideoFrame.from_ndarray(rgb, format="rgb24")
            v.pts, v.time_base = i, Fraction(1, fps)
            container.mux(video.encode(v))
            chunk = audio[i * step:(i + 1) * step]
            a = av.AudioFrame.from_ndarray(chunk[None], format="fltp", layout="mono")
            a.sample_rate, a.pts, a.time_base = 48000, i * step, Fraction(1, 48000)
            container.mux(sound.encode(a))
        container.mux(video.encode())
        container.mux(sound.encode())


def load_engine():
    from openspline_server.native import environment
    from openspline_server.worker import GPUEngine

    environment(Path.cwd())
    import torch

    started = time.perf_counter()
    engine = GPUEngine(dict(quality="high", model_dir="models/avatar",
                            audio_model_dir="models/audio"), world_size=1)
    return engine, time.perf_counter() - started


def render(engine, portrait, source, output, size, seed, progress):
    import torch

    if size not in (512, 640) or seed not in (0, 42, 123):
        raise ValueError("Invalid profile")
    audio = load_speech(source)
    if len(audio) > 30 * 48000:
        raise ValueError("30 seconds maximum")
    torch.cuda.reset_peak_memory_stats()
    engine.inf.infer_params.update(width=size, height=size)
    loaded = time.perf_counter()
    engine.prepare(str(portrait.resolve()), seed=seed)
    torch.cuda.synchronize()
    prepared = time.perf_counter()
    fps = engine.fps
    total = math.ceil(len(audio) * fps / 48000)
    history = np.zeros(engine.cache_samples, dtype=np.float32)
    speech = resample_poly(audio, 1, 3).astype(np.float32)
    block = engine.chunk_samples
    speech = np.pad(speech, (0, -len(speech) % block))
    frames, times = [], []
    for offset in range(0, len(speech), block):
        history = np.concatenate([history[block:], speech[offset:offset + block]])
        before = time.perf_counter()
        batch = engine.infer(history)
        times.append(time.perf_counter() - before)
        frames.extend(batch)
        progress(len(times), len(speech) // block)
    assert len(frames) >= total
    assert all(np.isfinite(t) and t > 0 for t in times)
    save_video(output, frames[:total], audio, fps)
    report = {
        "engine": "OpenSpline GPUEngine / SoulX-FlashHead Pro",
        "gpu": torch.cuda.get_device_name(0), "torch": torch.__version__,
        "width": frames[0].shape[1], "height": frames[0].shape[0],
        "seed": seed, "prepare_seconds": prepared - loaded,
        "block_seconds": times, "audio_seconds_per_block": block / 16000,
        "generated_frames": len(frames), "inference_seconds": sum(times),
        "inference_fps": len(frames) / sum(times),
        "peak_allocated_mib": torch.cuda.max_memory_allocated() / 2**20,
        "output_frames": total, "playback_fps": fps,
        "speech_seconds": len(audio) / 48000, "video_seconds": total / fps,
    }
    return report
