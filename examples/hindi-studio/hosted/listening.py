"""Read a portrait-specific set of natural listening poses from native Pro renders."""
import hashlib
from pathlib import Path

import numpy as np


def portrait_id(portrait):
    return hashlib.sha256(Path(portrait).read_bytes()).hexdigest()


def listening_frames(portrait, block, fps):
    path = Path("listening") / (portrait_id(portrait) + ".rgb")
    count = max(1, round(2.6 * fps / block)) * block
    try:
        if path.stat().st_size != 64*512*512*3:
            return None
        frames = np.memmap(path, mode="r", dtype=np.uint8, shape=(64,512,512,3))
    except OSError:
        return None
    if count != len(frames):
        frames = frames[np.arange(count)*len(frames)//count]
    return iter(frames.reshape(-1, block, 512, 512, 3))
