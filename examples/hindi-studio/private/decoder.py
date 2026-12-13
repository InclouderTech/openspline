"""Greedy single-session decoding. Replay a captured graph for each next token."""
import torch
from transformers import StaticCache


class GraphDecoder:
    """Qwen3 full attention with fixed storage and an explicit per-position mask."""

    def __init__(self, model, size=1536):
        self.model = model
        self.size = size
        self.cache = StaticCache(config=model.config, max_cache_len=size)
        self.slots = torch.arange(size, device="cuda")
        self.token = torch.zeros((1, 1), dtype=torch.long, device="cuda")
        self.pos = torch.zeros(1, dtype=torch.long, device="cuda")
        self.graph = torch.cuda.CUDAGraph()
        self.stream = torch.cuda.Stream()
        self.stream.wait_stream(torch.cuda.current_stream())
        with torch.cuda.stream(self.stream):
            for _ in range(3):
                self.forward(self.token, self.pos)
            with torch.cuda.graph(self.graph, stream=self.stream):
                self.output = self.forward(self.token, self.pos)
        torch.cuda.current_stream().wait_stream(self.stream)

    def forward(self, tokens, position):
        # Supply the full attention mask directly. Later slots can hold tokens
        # from a preceding step and must never participate in this prediction.
        mask = self.slots.view(1,1,1,-1) <= position.view(1,1,-1,1)
        result = self.model(input_ids=tokens, position_ids=position[None],
                            attention_mask={"full_attention": mask}, past_key_values=self.cache,
                            use_cache=True, cache_position=position, logits_to_keep=1)
        return result.logits[:, -1].argmax(dim=-1, keepdim=True)

    def generate(self, tokens, limit=96):
        count = tokens.shape[1]
        if count + limit > self.size:
            raise ValueError("Prompt exceeds graph cache")
        self.cache.reset()
        pred = self.forward(tokens, self.slots[:count])
        yield int(pred.item())
        self.pos.fill_(count)
        self.token.copy_(pred)
        for _ in range(limit-1):
            self.graph.replay()
            yield int(self.output.item())
            self.pos.add_(1)
            self.token.copy_(self.output)
