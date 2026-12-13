"""Keep the local Hindi language model on the same device as recognition and rendering."""
import json
import socket
from pathlib import Path
from threading import Thread

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer, TextIteratorStreamer


def main():
    tokenizer = AutoTokenizer.from_pretrained("models/llm", local_files_only=True)
    model = AutoModelForCausalLM.from_pretrained(
        "models/llm", dtype=torch.bfloat16, local_files_only=True,
        use_safetensors=True).to("cuda").eval()

    def answer(conn, messages):
        tokens = tokenizer.apply_chat_template(messages, add_generation_prompt=True,
                                                tokenize=True, return_tensors="pt").to("cuda")
        out = TextIteratorStreamer(tokenizer, skip_prompt=True, skip_special_tokens=True, timeout=12)

        @torch.inference_mode()
        def generate():
            try:
                model.generate(input_ids=tokens, attention_mask=torch.ones_like(tokens), streamer=out,
                               do_sample=False, max_new_tokens=96, use_cache=True)
            except Exception:
                out.end()
        worker = Thread(target=generate)
        worker.start()
        try:
            for text in out:
                if text and conn:
                    conn.sendall(json.dumps(text).encode()+b"\n")
        finally:
            worker.join()

    answer(None, [dict(role="user", content="नमस्ते")])
    sock = Path("brain.sock")
    sock.unlink(missing_ok=True)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(str(sock))
        listener.listen(2)
        while True:
            conn, _ = listener.accept()
            try:
                with conn, conn.makefile("rb") as inp:
                    answer(conn, json.loads(inp.readline(85000)))
            except Exception as exc:
                print("Model connection closed", type(exc).__name__, flush=True)


if __name__ == "__main__":
    main()
