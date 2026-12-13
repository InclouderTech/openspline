"""Offline CUDA regression check for Qwen3 incremental decoding, no model download."""

from pathlib import Path
import sys

import torch
from transformers import Qwen3Config, Qwen3ForCausalLM

sys.path.insert(0, str(Path(__file__).resolve().parent / "private"))
from decoder import GraphDecoder


@torch.inference_mode()
def main():
    torch.manual_seed(23)
    cfg = Qwen3Config(hidden_size=128, intermediate_size=384, num_hidden_layers=3,
                      num_attention_heads=4, num_key_value_heads=2, head_dim=32, vocab_size=512)
    model = Qwen3ForCausalLM(cfg).to(dtype=torch.bfloat16,device="cuda").eval()
    decoder = GraphDecoder(model, 192)
    for length in (31,57,31):
        prompt = torch.randint(1,511,(1,length),device="cuda")
        expected = model.generate(prompt, attention_mask=torch.ones_like(prompt),
                                  do_sample=False, max_new_tokens=8, pad_token_id=0)[0,length:]
        actual = list(decoder.generate(prompt,8))
        assert actual==expected.tolist()
    print("PASS · three CUDA graph runs matched standard greedy text generation")


if __name__=="__main__":
    main()
