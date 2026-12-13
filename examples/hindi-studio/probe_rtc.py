"""Opt-in paid test of your running WebRTC room with synthetic Hindi speech."""

import argparse
import asyncio
import contextlib
import json
import time
import uuid
from fractions import Fraction

import av
import numpy as np
from aiortc import (MediaStreamTrack, RTCBundlePolicy, RTCConfiguration, RTCPeerConnection,
                    RTCSessionDescription)
from aiortc.mediastreams import MediaStreamError

import cloud
from deploy_rtc import ROOM, Room


class Microphone(MediaStreamTrack):
    kind = "audio"

    def __init__(self):
        super().__init__()
        self.tick = 0
        self.start = self.last = self.first = None
        self.buffer = bytearray()

    async def recv(self):
        now = time.monotonic()
        if self.start is None:
            self.start = now
        await asyncio.sleep(max(0, self.start + self.tick * .02 - now))
        pcm = bytes(self.buffer[:640]).ljust(640, b"\x00")
        del self.buffer[:640]
        samples = np.frombuffer(pcm, np.int16)
        if np.abs(samples.astype(np.int32)).max() > 450:
            self.last = time.monotonic()
            self.first = self.first or self.last
        frame = av.AudioFrame.from_ndarray(samples.reshape(1, -1), format="s16", layout="mono")
        frame.pts, frame.sample_rate, frame.time_base = self.tick * 320, 16000, Fraction(1, 16000)
        self.tick += 1
        return frame


def synthesize():
    with contextlib.closing(cloud.session().client("polly")) as polly:
        for text in ("भारत की राजधानी क्या है?", "दो और दो कितने होते हैं?", "आपका नाम क्या है?"):
            result = polly.synthesize_speech(VoiceId="Kajal", LanguageCode="hi-IN", Engine="neural",
                                             Text=text, OutputFormat="pcm", SampleRate="16000")
            yield result["AudioStream"].read()


async def probe(face, model, provider="aws", *, exchange=None, inputs=None, cartesia=None, saved_voice=False):
    room = Room() if exchange is None else None
    if room and json.loads(room.read("status") or "{}").get("stage") != "ready":
        raise SystemExit("Wait for the room to be ready and close other calls.")
    prompts = list(synthesize()) if inputs is None else inputs
    pc = RTCPeerConnection(RTCConfiguration(iceServers=[], bundlePolicy=RTCBundlePolicy.MAX_BUNDLE))
    mic = Microphone()
    pc.addTrack(mic)
    pc.addTransceiver("video", direction="recvonly")
    control = pc.createDataChannel("studio")
    ready, audible, started = asyncio.Event(), asyncio.Event(), asyncio.Event()
    events, tasks, video = [], [], []
    failures, verified = [], []
    timings, changes = [], []
    previous = None
    last_sound = first_sound = 0.0

    @control.on("open")
    def opened():
        options = dict(cartesia or {})
        if saved_voice:
            options["useSaved"] = True
        control.send(json.dumps(dict(type="start", provider=provider, mic=cartesia is None, **options)))

    @control.on("message")
    def receive(raw):
        data = json.loads(raw)
        kind = data["type"]
        events.append((kind, time.monotonic()))
        if kind == "ready":
            ready.set()
        if kind == "playout":
            started.set()
        if kind == "voice" and data.get("saved") and data["name"].startswith("Cartesia"):
            verified.append(True)
        if kind in ("error", "turn_error"):
            failures.append(kind)
            ready.set()
            audible.set()
        if kind in ("playout", "profile", "voice", "question", "answer", "audio_start", "error", "turn_error"):
            print(data, flush=True)

    async def consume(track):
        nonlocal last_sound, first_sound, previous
        try:
            while True:
                frame = await track.recv()
                now = time.monotonic()
                if track.kind == "video":
                    assert frame.width == frame.height == 512
                    video.append(now)
                    if saved_voice:
                        crop = frame.to_ndarray(format="gray")[148:390:2,150:370:2].astype(np.float32)
                        if previous is not None and audible.is_set():
                            changes.append((now, np.abs(crop-previous).mean()))
                        previous = crop
                elif np.max(np.abs(frame.to_ndarray())) > 170:
                    if not audible.is_set() and started.is_set():
                        first_sound = now
                        audible.set()
                    last_sound = now
        except MediaStreamError:
            pass

    @pc.on("track")
    def track_received(track):
        tasks.append(asyncio.create_task(consume(track)))

    try:
        await pc.setLocalDescription(await pc.createOffer())
        offer = dict(face=face, model=model, sdp=pc.localDescription.sdp, id=uuid.uuid4().hex)
        if exchange is not None:
            payload = await exchange(offer)
            assert payload.get("id")==offer["id"]
        else:
            offer["auth"] = (ROOM / "auth").read_text()
            room.s3.put_object(Bucket=room.current()["bucket"], Key="offer", Body=json.dumps(offer).encode())
            for _ in range(70):
                payload = json.loads(room.read("answer") or "{}")
                if payload.get("id") == offer["id"]:
                    break
                await asyncio.sleep(.25)
            else:
                raise TimeoutError("No SDP answer")
        await pc.setRemoteDescription(RTCSessionDescription(payload["sdp"], "answer"))
        await asyncio.wait_for(ready.wait(), 65)
        if failures:
            raise RuntimeError("The session could not start")
        if cartesia is not None:
            control.send(json.dumps(dict(type="text", text="आपका नाम क्या है?")))
            await asyncio.wait_for(audible.wait(), 25)
            if failures or not verified:
                raise RuntimeError("No verified Cartesia audio")
            await asyncio.sleep(2)
            print("Verified Cartesia audio and in-memory key on the VM.")
        for i, pcm in enumerate(prompts):
            audible.clear()
            changes.clear()
            started.clear()
            mic.first = mic.last = None
            t0 = time.monotonic()
            mic.buffer.extend(pcm)
            if i == 1:
                await asyncio.sleep(1)
                cut = [t for kind, t in events if kind == "interrupt" and t >= t0]
                if cut and mic.first and last_sound > mic.first:
                    print("Barge-in to last received speech (ms)", round(1000*(last_sound-mic.first)))
                else:
                    print("Could not verify overlapping speech")
            await asyncio.wait_for(audible.wait(), 18)
            if failures:
                raise RuntimeError("The turn failed")
            await asyncio.sleep(.45 if i == 0 else 3.0)
            timings.append(round(1000*(first_sound-mic.last)))
            print("Last input to first received audio (ms)", timings[-1],
                  "video frames received", sum(t > t0 for t in video), flush=True)
            if saved_voice and last_sound>first_sound:
                active = [v for ts,v in changes if ts<=last_sound]
                print("Face crop changes per second",round(sum(v>1 for v in active)/(last_sound-first_sound),1),
                      "near repeats",sum(v<.5 for v in active),"of",len(active))
        if saved_voice and not verified:
            raise RuntimeError("The server did not confirm Cartesia synthesis")
        if timings:
            print("Median ms",round(np.median(timings)),"under 1000 ms",sum(t<1000 for t in timings),"of",len(timings))
        if len(video) > 1:
            print("Received video fps", round((len(video)-1)/(video[-1]-video[0]), 1))
        control.send('{"type":"end"}')
        await asyncio.sleep(.3)
        return timings
    finally:
        await pc.close()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--face", choices=["asha", "maya"], default="asha")
    parser.add_argument("--model", choices=["fast", "pro"], default="fast")
    parser.add_argument("--provider", choices=["aws", "turbo"], default="aws")
    args = parser.parse_args()
    asyncio.run(probe(args.face, args.model, args.provider))
