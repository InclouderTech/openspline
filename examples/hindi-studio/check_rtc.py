"""Offline tests for aligned playout, speech resumption and dropped video."""

import asyncio
import contextlib
import json
import sys
import tempfile
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent / "hosted"))
from media import GPU, Playout
from recognizer import HindiGPU
from listening import listening_frames
from prepare_listening import publish


def poses():
    with tempfile.TemporaryDirectory() as work, contextlib.chdir(work):
        Path("asha.png").write_bytes(b"test-portrait")
        assert listening_frames("asha.png",16,25) is None
        Path("takes").mkdir()
        take = np.memmap("takes/asha-89.rgb",dtype=np.uint8,mode="w+",shape=(68,512,512,3))
        take[:,0,0,0] = np.arange(len(take))
        take.flush()
        del take
        publish("asha",89,2,65)
        blocks = listening_frames("asha.png",16,25)
        assert [block[0,0,0,0] for block in blocks]==[2,18,34,50]
        del blocks
        assert len(list(listening_frames("asha.png",8,22)))==7
        assert len(list(listening_frames("asha.png",16,8)))==1
        Path("asha.png").write_bytes(b"different-portrait")
        assert listening_frames("asha.png",16,25) is None


class Call:
    def __init__(self):
        self.events = []

    async def input_event(self, kind, text=""):
        self.events.append((kind, text))


class SpeechSocket:
    def __init__(self):
        self.results = asyncio.Queue()

    def write(self, data):
        assert int.from_bytes(data[:4], "little") == len(data) - 4

    async def drain(self):
        pass

    async def readline(self):
        return await self.results.get()


async def speech():
    socket = SpeechSocket()
    stt, call = HindiGPU(socket, socket), Call()
    listener = asyncio.create_task(stt.listen(call))

    async def frames(count, value):
        for _ in range(count):
            data = np.full(320, value, dtype="<i2").tobytes()
            await stt.send_bytes(data)
            await stt.consider_pause(call, data)
            await asyncio.sleep(0)

    try:
        await frames(25, 0)
        assert not call.events
        await frames(15, 1000)
        await frames(5, 0)
        socket.results.put_nowait(json.dumps("मुझे बताओ"))
        await frames(4, 0)
        assert call.events[-1][0] == "turn.eager_end"
        await frames(12, 1200)
        assert call.events[-1][0] == "turn.resume"
        await frames(6, 0)
        socket.results.put_nowait(json.dumps("मुझे बताओ समय क्या है"))
        await frames(30, 0)
        assert [t for k, t in call.events if k == "turn.end"] == ["मुझे बताओ समय क्या है"]
        stt.streaming = True
        call.events.clear()
        await frames(46, 1200)
        socket.results.put_nowait(json.dumps("आपका नाम क्या है"))
        # Continue speaking without reaching another periodic snapshot.
        await frames(4, 1200)
        assert ("turn.eager_end","आपका नाम क्या है") in call.events
        assert all(k!="turn.end" for k,_ in call.events)
        await frames(4, 0)
        socket.results.put_nowait(json.dumps("आपका नाम क्या है और आप कहाँ हैं"))
        await frames(25, 0)
        assert [t for k,t in call.events if k=="turn.end"]==["आपका नाम क्या है और आप कहाँ हैं"]
    finally:
        listener.cancel()
        await asyncio.gather(listener, return_exceptions=True)


async def media():
    line = Playout("asha")
    onset = []
    line.onset = True
    line.on_play = lambda: onset.append(True)
    frames = np.ones((8, 512, 512, 3), np.uint8)
    pcm = np.full(7680, 1500, dtype="<i2").tobytes()
    line.push(pcm, frames, 25)
    pts, _ = line.audio[0]
    assert abs((line.video[0][0]-line.origin)*24000 - pts) < 1
    assert line.sound(pts)[0, 0] == 1500 and onset == [True]
    assert line.picture(line.video[0][0])[0, 0, 0] == 1
    gpu = GPU(line)
    gpu.size, gpu.fps = len(pcm), 25
    started, release = asyncio.Event(), asyncio.Event()

    async def render(data, *, opening=False):
        started.set()
        await release.wait()
        return frames

    gpu.render = render
    render_task = asyncio.create_task(gpu.send_audio(pcm, 24000))
    await started.wait()
    await gpu.interrupt()
    release.set()
    await render_task
    assert not line.audio and not line.video and not line.sound(pts + 480).any()
    calls = []

    async def prediction(data, *, opening=False):
        calls.append(data)
        return frames

    gpu.render = prediction
    gpu.prefetch(pcm)
    await asyncio.sleep(0)
    assert calls==[pcm] and not line.audio and not line.video
    await gpu.send_audio(pcm,24000)
    assert calls==[pcm] and line.audio and line.video
    await gpu.interrupt()
    gpu.prefetch(pcm)
    await asyncio.sleep(0)
    changed = bytes(len(pcm))
    await gpu.send_audio(changed,24000)
    assert calls==[pcm,pcm,changed] and not line.audio[-1][1].any()
    await gpu.interrupt()
    gpu.count, gpu.size, gpu.lead = 16, 2*len(pcm), 4
    chunk = (pcm*2)[:gpu.opening_size()]
    rendered = np.arange(16).reshape(16,1,1,1)

    async def aligned(data, *, opening=False):
        assert opening and data == bytes(len(pcm)//2) + chunk
        return rendered

    gpu.render = aligned
    gpu.prefetch(chunk)
    await gpu.send_audio(chunk, 24000)
    assert len(line.video)==12 and line.video[0][1].item()==4
    assert line.audio[0][1].tobytes()==chunk
    assert abs(line.last-line.video[0][0]-.48)<.0001
    await gpu.interrupt()
    line.idle = [frames[0],frames[0]*2,frames[0]*3]
    line.frame = line.idle[1]
    assert line.picture(line.origin)[0,0,0]==2 and line.picture(line.origin+.04)[0,0,0]==3


if __name__ == "__main__":
    poses()
    asyncio.run(speech())
    asyncio.run(media())
    print("PASS · pause, resumption, single final, aligned audio/video and late frame discard")
