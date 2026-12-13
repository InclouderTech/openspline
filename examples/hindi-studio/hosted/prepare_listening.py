"""Generate listening takes with OpenSpline Pro's native time base on the VM GPU."""
import argparse
import base64
import io
from pathlib import Path
import os

import numpy as np

from listening import portrait_id


def preview(path):
    """Encode a muted browser preview of the same 64 poses. No speech track."""
    import av
    data = np.memmap(path, mode="r", dtype=np.uint8, shape=(64,512,512,3))
    output = io.BytesIO()
    with av.open(output, mode="w", format="mp4") as mux:
        video = mux.add_stream("libx264",rate=25)
        video.width = video.height = 512
        video.pix_fmt = "yuv420p"
        video.options = {"crf":"20", "preset":"fast"}
        for frame in data:
            mux.mux(video.encode(av.VideoFrame.from_ndarray(frame,format="rgb24")))
        mux.mux(video.encode())
    return base64.b64encode(output.getvalue()).decode("ascii")


def generate(faces, seeds, blocks):
    from openspline_server.native import environment
    from openspline_server.worker import GPUEngine

    environment(Path.cwd())
    model = GPUEngine(dict(quality="high", model_dir="models/avatar",
                           audio_model_dir="models/audio"), world_size=1)
    if model.fps!=25 or model.chunk_samples!=28*640:
        raise RuntimeError("Expected native 28-frame OpenSpline Pro blocks.")
    out = Path("takes")
    out.mkdir(exist_ok=True,mode=0o700)
    for seed in seeds:
        for face in faces:
            rng = np.random.default_rng(seed)
            model.prepare(str(Path(face+".png").resolve()),seed=seed)
            audio = np.zeros(model.cache_samples,np.float32)
            path=out/f"{face}-{seed}.rgb"
            with path.with_suffix(".part").open("wb") as stream:
                for i in range(blocks):
                    silence=rng.uniform(-1e-5,1e-5,model.chunk_samples).astype(np.float32)
                    audio=np.concatenate((audio[model.chunk_samples:],silence))
                    frames=model.infer(audio)
                    if frames.shape!=(28,512,512,3):
                        raise RuntimeError("Unexpected Pro frame shape")
                    stream.write(frames.tobytes())
            path.with_suffix(".part").replace(path)
            print("Take ready",face,seed,flush=True)


def publish(face, seed, start, end):
    """Select a reviewed interval with a natural blink and a small loop seam."""
    path = Path("takes") / f"{face}-{seed}.rgb"
    take = np.memmap(path,mode="r",dtype=np.uint8).reshape(-1,512,512,3)
    if not (0 <= start <= end-63 < len(take)-63):
        raise ValueError("Choose at least 64 complete frames within this take.")
    out = Path("listening")
    out.mkdir(exist_ok=True,mode=0o700)
    target = out / (portrait_id(face+".png") + ".rgb")
    tmp = target.with_suffix(".part")
    take[np.linspace(start,end,64).round().astype(int)].tofile(tmp)
    tmp.replace(target)
    target.with_suffix(".b64").write_text(preview(target))
    print("Ready",face,seed,start,end)


if __name__=="__main__":
    os.umask(0o077)
    p=argparse.ArgumentParser()
    p.add_argument("--faces",nargs="+",choices=["asha","maya"],default=["asha","maya"])
    p.add_argument("--seeds",type=int,nargs="+",default=[89,16,123])
    p.add_argument("--blocks",type=int,default=7)
    p.add_argument("--publish",type=int,nargs=3,metavar=("SEED","START","END"))
    args=p.parse_args()
    if args.publish:
        if len(args.faces)!=1:
            p.error("Select one --faces value to publish")
        publish(args.faces[0],*args.publish)
    else:
        generate(args.faces,args.seeds,args.blocks)
