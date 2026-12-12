"""Keep the CRT streaming client's CPU work away from the WebRTC event loop."""

import asyncio
import contextlib
import json
import re
import struct
import sys
from pathlib import Path

import numpy as np

import aws_speech
import cloud


class HindiGPU:
    """Decode a short pause while waiting for confirmation that speech has stopped."""

    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer
        self.frames = bytearray()
        self.generation = self.quiet = self.voiced = 0
        self.work = asyncio.Queue(1)
        self.pending = ""
        self.draft = False
        self.attempted = None

    @classmethod
    async def open(cls):
        return cls(*await asyncio.open_unix_connection("speech.sock"))

    async def close(self):
        self.writer.close()
        with contextlib.suppress(ConnectionError):
            await self.writer.wait_closed()

    async def send_bytes(self, data):
        self.frames.extend(data)

    async def consider_pause(self, call, data):
        samples = np.frombuffer(data, dtype="<i2").astype(np.float32)
        if len(self.frames) < 23 * 32000 and np.mean(samples*samples) > 400**2:
            if self.quiet:
                self.generation += 1
                self.pending = ""
                if self.draft:
                    self.draft = False
                    await call.input_event("turn.resume")
            self.quiet = 0
            self.voiced += len(samples)
            if self.voiced - len(samples) < 1280 <= self.voiced:
                await call.input_event("turn.start")
        else:
            self.quiet += len(samples)
        if not self.voiced:
            del self.frames[:-6400]
            return
        if self.voiced < 2240 and self.quiet >= 5600:
            self.reset()
            return
        # Bound even continuous speech. Queue only the latest valid snapshot.
        if len(self.frames) >= 23 * 32000:
            self.quiet = max(self.quiet, 8800)
            del self.frames[23 * 32000:]
        if self.quiet >= 1280 and self.voiced >= 2240 and self.attempted != self.generation:
            self.attempted = self.generation
            if self.work.full():
                self.work.get_nowait()
            self.work.put_nowait((self.generation, bytes(self.frames)))
        if self.pending:
            await self.commit(call)

    def reset(self):
        self.generation += 1
        self.frames.clear()
        self.voiced = self.quiet = 0
        self.pending = ""
        self.draft = False

    async def commit(self, call):
        text = self.pending
        complete = re.search(r"(?:है|हैं|क्या|होगा|बताओ|सुनाओ|बताइए|कौन|कैसे|करो|करें|चाहिए|हूँ|हो|नमस्ते)[।?!.]*$", text)
        if self.quiet >= (4160 if complete else 7360):
            self.reset()
            await call.input_event("turn.end", text)
        elif not self.draft:
            self.draft = True
            await call.input_event("turn.eager_end", text)

    async def listen(self, call):
        while True:
            generation, raw = await self.work.get()
            if generation != self.generation:
                continue
            self.writer.write(struct.pack("<I", len(raw)) + raw)
            await self.writer.drain()
            text = json.loads(await asyncio.wait_for(self.reader.readline(), 8))
            if generation != self.generation:
                continue
            if text:
                self.pending = text
                await self.commit(call)
            else:
                self.reset()


class IsolatedTranscribe(aws_speech.Transcribe):
    @classmethod
    async def open(cls):
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-u", str(Path(__file__).resolve()), cloud.REGION,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
        instance = cls(proc)
        try:
            if await proc.stdout.readline() != b"ready\n":
                raise ConnectionError("Recognizer failed to start")
            return instance
        except BaseException:
            await instance.close()
            raise

    async def send_bytes(self, data):
        if not self.closed:
            self.stream.stdin.write(data)
            await self.stream.stdin.drain()

    async def results(self):
        while not self.closed:
            row = await self.stream.stdout.readline()
            if not row:
                break
            yield json.loads(row)

    async def close(self):
        if self.closed:
            return
        self.closed = True
        self.stream.stdin.close()
        try:
            await asyncio.wait_for(self.stream.wait(), 2)
        except asyncio.TimeoutError:
            with contextlib.suppress(ProcessLookupError):
                self.stream.kill()
            await self.stream.wait()


async def main():
    cloud.REGION = sys.argv[1]
    stream = await aws_speech.Transcribe.open()
    pipe = asyncio.StreamReader()
    await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(pipe), sys.stdin.buffer)

    async def send():
        while pcm := await pipe.read(1920):
            await stream.send_bytes(pcm)

    async def listen():
        async for text, partial in stream.results():
            print(json.dumps([text, partial]), flush=True)

    print("ready", flush=True)
    tasks = [asyncio.create_task(send()), asyncio.create_task(listen())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        await stream.close()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


if __name__ == "__main__":
    asyncio.run(main())
