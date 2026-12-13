"""Hindi recognition in GPU memory. No audio or transcript files are written."""

import json
import os
import socket
import struct
from pathlib import Path

import numpy as np
import torch
from transformers import WhisperForConditionalGeneration, WhisperProcessor

NAME = os.environ.get("WHISPER_PATH", "openai/whisper-large-v3-turbo")
REV = "41f01f3fe87f28c78e2fbf8b568835947dd65ed9"


@torch.inference_mode()
def run():
    processor = WhisperProcessor.from_pretrained(NAME, revision=REV)
    model = WhisperForConditionalGeneration.from_pretrained(
        NAME, revision=REV, use_safetensors=True, dtype=torch.float16).to("cuda").eval()

    def transcribe(raw):
        audio = np.frombuffer(raw, "<i2").astype(np.float32) / 32768
        features = processor(audio, sampling_rate=16000, return_tensors="pt",
                             return_attention_mask=True)
        tokens = model.generate(
            input_features=features.input_features.to("cuda", dtype=torch.float16),
            attention_mask=features.attention_mask.to("cuda"),
            task="transcribe", language="hi", max_new_tokens=150, num_beams=1,
            do_sample=False, return_timestamps=False)
        return processor.batch_decode(tokens, skip_special_tokens=True)[0].strip()

    transcribe(bytes(32000))
    path = Path("speech.sock")
    path.unlink(missing_ok=True)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(str(path))
        server.listen(1)
        while True:
            conn, _ = server.accept()
            try:
                with conn, conn.makefile("rb") as source:
                    while header := source.read(4):
                        size, = struct.unpack("<I", header)
                        if size % 2 or not 0 < size <= 25 * 32000:
                            break
                        data = source.read(size)
                        if len(data) != size:
                            break
                        text = transcribe(data)
                        conn.sendall(json.dumps(text).encode() + b"\n")
            except Exception as exc:
                print("Speech connection ended", type(exc).__name__, flush=True)


if __name__ == "__main__":
    run()
