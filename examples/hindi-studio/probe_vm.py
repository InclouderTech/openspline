"""Exercise the VM login, HTTPS offer and direct WebRTC tracks from a real client."""
import argparse
import asyncio
from pathlib import Path

import aiohttp
from deploy_private import Machine, DIR
from probe_rtc import probe


async def test(face, folder, model="fast", *, cartesia=None, gpt_cartesia=False):
    vm = Machine()
    host = vm.cfg["url"]
    async with aiohttp.ClientSession(headers={"Origin":host}) as client:
        async with client.get(host+"/") as page:
            assert page.status==200 and "Private call code" in await page.text()
        async with client.put(host+"/call",json={}) as blocked:
            assert blocked.status==401
        async with client.post(host+"/login",json=dict(code=(DIR/"code").read_text()),
                               allow_redirects=False) as auth:
            assert auth.status==200
        async with client.get(host+"/") as page:
            html = await page.text()
            assert page.status==200 and "Start live call" in html
            if gpt_cartesia and ('const openAI=true;' not in html or '"voiceSaved": true' not in html):
                raise RuntimeError("Connect GPT-4.1 mini and save a Cartesia voice before testing.")
        for name in ("asha","maya"):
            async with client.get(host+"/"+name+".png") as img:
                assert img.status==200 and (await img.read()).startswith(b"\x89PNG")
        print("Sign-in, authorization and both portraits verified",flush=True)

        async def exchange(offer):
            async with client.put(host+"/call",json=offer,allow_redirects=False) as r:
                r.raise_for_status()
                return await r.json()
        inputs = [Path(folder, f"prompt{i}.raw").read_bytes() for i in range(3)] if folder else None
        if gpt_cartesia:
            return await probe(face,model,"cartesia",exchange=exchange,inputs=inputs,saved_voice=True)
        elif cartesia is not None:
            await probe(face,model,"cartesia",exchange=exchange,inputs=[],cartesia=cartesia)
        else:
            await probe(face,model,"turbo",exchange=exchange,inputs=inputs)


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--face",choices=["asha","maya"],default="asha")
    parser.add_argument("--model",choices=["quick","fast","pro"],default="fast")
    parser.add_argument("--inputs",help="Directory with three 16 kHz signed PCM test prompts. Otherwise use synthetic Polly inputs.")
    args=parser.parse_args()
    parser.add_argument("--gpt-cartesia",action="store_true",help="Require GPT-4.1 mini and test the saved Sonic voice.")
    asyncio.run(test(args.face,args.inputs,args.model,gpt_cartesia=args.gpt_cartesia))
