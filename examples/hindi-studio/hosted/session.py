"""One signed invitation, one WebRTC call at a time. No HTTP listener on the VM."""

import asyncio
import contextlib
import traceback
import hmac
import json
import os
import re
import time
import urllib.request
from pathlib import Path

import aiohttp
from aiortc import RTCBundlePolicy, RTCConfiguration, RTCPeerConnection, RTCRtpSender, RTCSessionDescription
from aiortc.codecs import h264, vpx
import aioice.ice

import aws_speech
import cloud
import conversation
import speech
from recognizer import HindiGPU, IsolatedTranscribe
from media import AudioOut, GPU, Playout, Transport, VideoOut

# Start with enough bandwidth for a moving 512px face. Congestion feedback
# can still reduce the rate on links that cannot sustain it.
h264.DEFAULT_BITRATE = min(2400000, h264.MAX_BITRATE)
vpx.DEFAULT_BITRATE = min(1500000, vpx.MAX_BITRATE)


def ec2_address(name):
    base = "http://169.254.169.254/latest/"
    req = urllib.request.Request(base+"api/token", method="PUT",
                                 headers={"X-aws-ec2-metadata-token-ttl-seconds":"60"})
    with urllib.request.urlopen(req, timeout=3) as r:
        token = r.read().decode()
    req = urllib.request.Request(base+"meta-data/"+name, headers={"X-aws-ec2-metadata-token":token})
    with urllib.request.urlopen(req, timeout=3) as r:
        return r.read().decode()


async def answer(pc, desc, local, public, port):
    # The browser initiates ICE against our one reachable port. Accept only
    # authenticated peer-reflexive candidates, never dial SDP-supplied hosts.
    sdp = "\r\n".join(s for s in desc.splitlines() if not s.startswith(
        ("a=candidate:", "a=end-of-candidates", "a=remote-candidates:"))) + "\r\n"
    await pc.setRemoteDescription(RTCSessionDescription(sdp, "offer"))
    # The pinned aiortc release buffers four input packets. A single complete
    # packet is sufficient to start decoding a live microphone on a stable link.
    for receiver in pc.getReceivers():
        buf = getattr(receiver, "_RTCRtpReceiver__jitter_buffer", None)
        if getattr(receiver.track, "kind", None)=="audio" and getattr(buf,"_keep",None)==3:
            buf._keep = 0
    loop = asyncio.get_running_loop()
    create = loop.create_datagram_endpoint
    addresses = aioice.ice.get_host_addresses

    async def bind(factory, *args, **kwargs):
        if kwargs.get("local_addr") == (local, 0):
            kwargs["local_addr"] = (local, port)
        return await create(factory, *args, **kwargs)

    # aioice allocates an ephemeral UDP socket by default. This process has
    # exactly one peer and one BUNDLE socket, bound during gathering only.
    try:
        aioice.ice.get_host_addresses = lambda **kw: [local]
        loop.create_datagram_endpoint = bind
        await pc.setLocalDescription(await pc.createAnswer())
    finally:
        loop.create_datagram_endpoint = create
        aioice.ice.get_host_addresses = addresses
    result = pc.localDescription.sdp.replace(" "+local+" ", " "+public+" ")
    if f" {public} {port} typ host" not in result:
        raise RuntimeError("ICE socket unavailable")
    return result


async def talk(transport, avatar, opts, connected):
    async with contextlib.AsyncExitStack() as stack:
        model = await asyncio.to_thread(conversation.bedrock_client)
        stack.callback(model.close)
        http = polly = voice = stt = None
        if opts.get("provider") == "cartesia":
            key = opts.pop("key", "")
            if not 10 <= len(key) <= 512:
                raise speech.VoiceError("Enter your Cartesia key for this call.")
            http = await stack.enter_async_context(aiohttp.ClientSession(
                headers={"Cartesia-Version":speech.VERSION, "Authorization":"Bearer "+key},
                timeout=aiohttp.ClientTimeout(total=25, connect=8)))
            voice = await speech.choose_voice(http, "")
            if opts["mic"]:
                stt = await stack.enter_async_context(http.ws_connect(
                    conversation.STT_URL, params=conversation.STT_PARAMS, headers={"X-API-Key":key},
                    heartbeat=15, max_msg_size=1024*1024))
                if (await asyncio.wait_for(stt.receive_json(), 10)).get("type") != "connected":
                    raise speech.VoiceError("Cartesia did not connect.")
        else:
            polly = await asyncio.to_thread(aws_speech.polly_client)
            stack.callback(polly.close)
            if opts["mic"]:
                if opts.get("provider") == "turbo":
                    try:
                        stt = await HindiGPU.open()
                    except OSError:
                        transport.emit(type="error", text="GPU speech is unavailable. Select AWS · Kajal.")
                        await asyncio.sleep(.4)
                        return
                else:
                    stt = await asyncio.wait_for(IsolatedTranscribe.open(), 16)
                stack.push_async_callback(stt.close)
        call = conversation.Conversation(transport, "आशा" if opts["face"]=="asha" else "माया",
                                         avatar, http, voice, model, stt, polly)
        await call.run(connected)


async def serve(offer, local, public, cfg, put, *, handler=talk):
    face, model = offer["face"], offer["model"]
    if face not in ("asha", "maya") or model not in ("fast", "quick", "pro"):
        return
    line = Playout(face)
    avatar = GPU(line)
    pc = RTCPeerConnection(RTCConfiguration(iceServers=[], bundlePolicy=RTCBundlePolicy.MAX_BUNDLE))
    connected = asyncio.Event()
    done = asyncio.Event()
    options = asyncio.get_running_loop().create_future()
    incoming = []
    channel = transport = mic = talk_task = None
    jid = offer["id"]

    @pc.on("track")
    def track(t):
        if t.kind == "audio":
            incoming.append(t)

    @pc.on("connectionstatechange")
    def state():
        if pc.connectionState in ("failed", "closed"):
            done.set()

    @pc.on("datachannel")
    def data(ch):
        nonlocal channel, transport
        if channel is not None or ch.label != "studio":
            return
        channel = ch
        transport = Transport(ch, line)

        @ch.on("message")
        def message(raw):
            if not options.done():
                if not isinstance(raw, str) or len(raw) > 2048:
                    return
                try:
                    first = json.loads(raw)
                    if first.get("type") == "start":
                        options.set_result(first)
                        connected.set()
                except (AttributeError, ValueError):
                    pass
            else:
                transport.command(raw)

        @ch.on("close")
        def close():
            done.set()

    pc.addTrack(AudioOut(line))
    sender = pc.addTrack(VideoOut(line))
    video = next(t for t in pc.getTransceivers() if t.sender is sender)
    codecs = RTCRtpSender.getCapabilities("video").codecs
    video.setCodecPreferences(sorted(codecs, key=lambda c: c.mimeType.lower() != "video/h264"))
    try:
        sdp = await answer(pc, offer["sdp"], local, public, cfg["port"])
        await put("answer", dict(id=jid, sdp=sdp))
        await asyncio.wait_for(connected.wait(), 23)
        opts = options.result()
        opts.update(face=face, mic=opts.get("mic") is True)
        if opts["mic"] and incoming:
            mic = asyncio.create_task(transport.microphone(incoming[0]))
        transport.emit(type="loading", text="Preparing "+face.title()+"…")
        profile = await avatar.start(face, model)
        transport.emit(type="profile", **profile)
        await put("status", dict(stage="calling", **profile))
        talk_task = asyncio.create_task(handler(transport, avatar, opts, lambda: not done.is_set()))
        closed = asyncio.create_task(done.wait())
        try:
            await asyncio.wait((talk_task, closed), return_when=asyncio.FIRST_COMPLETED)
            if talk_task.done():
                talk_task.result()
        finally:
            closed.cancel()
    except Exception as exc:
        print("Call ended", type(exc).__name__, flush=True)
        paths = [(Path(x.filename).name, x.lineno) for x in traceback.extract_tb(exc.__traceback__)[-4:]]
        if transport:
            transport.emit(type="error", text=str(exc) if isinstance(exc,speech.VoiceError)
                           else "The call could not continue. Please reconnect.")
            await asyncio.sleep(.15)
        await put("status", dict(stage="error", error=type(exc).__name__, lines=paths))
        await asyncio.sleep(2)
    finally:
        done.set()
        tasks = [t for t in (mic, talk_task) if t]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await pc.close()
        await avatar.close()


async def main():
    cfg = json.loads(Path("endpoints.json").read_text())
    cloud.REGION = cfg.get("region", cloud.REGION)
    if cloud.REGION == "us-east-1":
        conversation.MODEL = "us.amazon.nova-micro-v1:0"
    keys = json.loads(Path("temporary.json").read_text())
    Path("temporary.json").unlink()
    os.environ.update(AWS_ACCESS_KEY_ID=keys["AccessKeyId"], AWS_SECRET_ACCESS_KEY=keys["SecretAccessKey"],
                      AWS_SESSION_TOKEN=keys["SessionToken"])
    local, public = ec2_address("local-ipv4"), ec2_address("public-ipv4")
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=8)) as http:
        async def put(name, obj):
            async with http.put(cfg[name], data=json.dumps(obj).encode(), allow_redirects=False) as res:
                if res.status != 200:
                    raise RuntimeError("Signaling failed")
        seen = set()
        def ready():
            return dict(stage="ready", turbo=Path("speech.sock").exists())
        last = ready()
        await put("status", last)
        until = time.monotonic()+480
        while time.monotonic() < until and time.time() < cfg["expires"]:
            await asyncio.sleep(.4)
            if last != ready():
                last = ready()
                await put("status", last)
            try:
                async with http.get(cfg["offer"], allow_redirects=False) as r:
                    if r.status != 200 or not 0 < (r.content_length or 0) < 96000:
                        continue
                    offer = json.loads(await r.read())
                if not hmac.compare_digest(offer["auth"], cfg["auth"]):
                    continue
                if not re.fullmatch("[a-f0-9]{32}", offer["id"]) or offer["id"] in seen:
                    continue
                seen.add(offer["id"])
                await serve(offer, local, public, cfg, put)
                last = ready()
                await put("status", last)
                until = time.monotonic()+480
            except (KeyError, TypeError, ValueError, aiohttp.ClientError, asyncio.TimeoutError):
                pass
        await put("status", dict(stage="off"))


if __name__ == "__main__":
    asyncio.run(main())
