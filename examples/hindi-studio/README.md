# Hindi Studio

Talk to Asha or Maya in Hindi. For live audio and video, use the temporary AWS WebRTC room below. The separate desktop studio includes local login, encrypted key storage and video export.

<img src="asha.png" width="260" alt="Asha, the fictional Hindi Studio avatar">

## Single-VM call with a public test address

The separate `deploy_private.py` launcher puts the page, authentication, WebRTC signaling, Pipecat and all conversation models on one GPU VM. The application does not use S3. A temporary [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) terminates HTTPS for the UI and setup. Cloudflare can see the web requests, including sign-in and connection metadata. WebRTC media flows directly to the VM over UDP 41533. Both network paths cross the public internet. This is a temporary single-user demo.

Whisper large-v3-turbo, Qwen3-4B-Instruct-2507 and OpenSpline run on the VM. **Priyamvada · local** uses Piper on the same VM without a provider key. Check the [voice model card](https://huggingface.co/rhasspy/piper-voices/blob/main/hi/hi_IN/priyamvada/medium/MODEL_CARD) and all model licenses before commercial use. Only Lite is enabled on 24 GB GPUs. Keep the call code private. The browser gets a secure HTTP-only session cookie. There is no persistent conversation database in this mode.

**Cartesia · Sonic** sends the assistant's Hindi reply text to [Cartesia SSE](https://docs.cartesia.ai/api-reference/tts/sse). Microphone recognition stays on the VM. Enter a key and optional voice ID when joining. To reuse a key in the local Studio vault, run `python connect_cartesia.py` in the laptop voice environment and unlock it locally. This starts one short paid test on the running VM. The key travels over the encrypted WebRTC data channel. The call page confirms Sonic after it receives speech from Cartesia. Provider errors are shown to the caller.

The helper and the optional checkbox retain a verified key in VM process memory. Everyone with the call code can use that voice. End the call and click **Forget saved Cartesia voice** to remove it. An app restart also clears it. The desktop vault is separate. Run `python check_vm_voice.py` to test the VM provider with a simulated service.

### GPT-4.1 mini on an existing persistent VM

For a running, sealed VM provisioned with `--keep-running`, use `python connect_openai.py` in the operator's local voice environment. The interactive prompt sends the key over pinned SSH via a temporary EC2 Instance Connect Endpoint. This needs AWS CLI v2 and permission to open the maintenance connection and send an ephemeral SSH public key. A short paid streaming test must succeed before the VM changes the model. Refresh the call page to check the selected model. Anyone with the private call code can use the connected account. Run `python connect_openai.py forget` to clear the in-memory key and restore Qwen. Restarting the model service also clears the key.

Pipecat sends partial transcripts and recent messages to [GPT-4.1 mini](https://developers.openai.com/api/docs/models/gpt-4.1-mini) with streaming enabled and `store=false`. Tentative turns can consume tokens. Cartesia receives reply text only after a turn is confirmed. OpenAI and Cartesia run externally. Whisper and the avatar use the VM GPU. Provider latency and network conditions affect the response time.

With a verified Cartesia voice and three synthetic Hindi PCM inputs in `vm/`, add `--benchmark` to the connection command. Alternatively run `python probe_vm.py --gpt-cartesia --inputs FOLDER`. The probe checks the selected model and confirmed Sonic audio, times the last active input packet to the first decoded reply, and reports received fps and changes in a central face crop. The crop metric is an estimate of movement and does not measure lip alignment. For an offline test, `python check_openai.py` exercises real Pipecat with simulated OpenAI and Cartesia endpoints.

### Renderer and VM setup

**Listening motion.** The authenticated call page can play a muted preview before joining. It respects reduced-motion preferences. During a call, the renderer can show a short, repeating sequence of Pro frames, with natural blinks and changes in gaze, while it waits for speech. The first audio block always switches to live synthesis. No recorded reply is used. If there is no matching sequence, startup generates the original silent frames. Replacing a portrait invalidates the previous sequence.

To prepare the motion on a VM with both models and spare GPU memory, use the renderer environment and working directory from `private/run.sh`. Run `.venv/bin/python app/prepare_listening.py --seeds 89 --blocks 7` outside calls. This renders native 25 fps Pro sequences with the upstream near-silent input. Check the eyes, mouth and the transition from end to start before selecting 64 frames. The current samples use `.voice/bin/python app/prepare_listening.py --faces asha --publish 89 126 189` and `.voice/bin/python app/prepare_listening.py --faces maya --publish 89 95 158`. Frame indexes are inclusive. The resulting raw RGB files are local to the VM under `listening/`. They are not part of the repository.

**Live · Smooth 512** uses 16-frame blocks and four denoising passes, including the opening block. At 25 fps on a fast GPU, four initial context frames are discarded to reduce waiting time without shifting the audio. Quick uses shorter blocks. Pro can fall below conversational frame rates. Browsers with video frame callbacks show the received frame rate, which includes any repeated frames.

For a paid deployment on Linux or WSL, configure the AWS settings below and set `STUDIO_MAYA` to the second portrait. The new launcher also requires AWS access to encrypted gp3 volumes, snapshots and EC2 security groups, a local OpenSSH client, and access to the public software sources. The optional EC2 Instance Connect Endpoint requires AWS CLI v2 and network permissions. Set `STUDIO_PRIVATE_AZ` to an available zone before starting. Use an isolated `STUDIO_HOME` per test. It contains the temporary VM state under `vm/`.

For one command that installs the public dependencies directly on a fresh GPU, run `python deploy_private.py start`. It prints the test URL, closes the setup port and stays open for cleanup. The code is in `vm/code` inside the configured home directory. An optional `--code-file` argument also writes a copy to the path you choose.

For an ongoing test, `python deploy_private.py start --keep-running` disables the automatic shutdown and the room expiration. Compute continues to accrue charges until explicitly stopped, including after a failed setup. The browser cookie lasts 12 hours. A silent call can still disconnect after three minutes. Rejoin with the access code. The temporary tunnel address can change if its process restarts. Check the VM with `python deploy_private.py status`. The `stop` command terminates this test instance and removes its disks.

Live mode uses a CUDA graph for Qwen3 decoding and runs the Whisper weights through CTranslate2. While you speak, the VM can prepare a tentative first phrase. Only a matching final transcript can release it. The video queue accepts a prepared block only if both the requested audio and interruption counter still match. Tests measure from the last active microphone packet to the first decoded response on the client. They exclude the physical speaker and microphone. Run `check_decoder.py` in the CUDA environment and `check_rtc.py` in the voice environment to test these paths offline.

To prepare the software on a separate CPU machine first, follow these steps.

1. Run `python deploy_private.py build` to prepare the runtime on a disposable CPU machine. Wait until the builder terminates and the encrypted model disk is available. The builder downloads public packages and model weights. It has no inbound rules.
2. Run `python deploy_private.py launch`. The GPU uses the model disk in the same availability zone and a new encrypted system disk. Setup initially permits key-based SSH only from the detected public IPv4 address. For a network that blocks SSH, run `python deploy_private.py endpoint` to use EC2 Instance Connect instead. The launcher pins the SSH host key reported by the EC2 console.
3. Run `python deploy_private.py deploy`, then `python deploy_private.py tunnel`. Open the printed HTTPS address and enter the code from `vm/code` inside the configured home directory. Allow microphone access on the call page. Test audio and interruptions with headphones. Run `python check_vm.py` for offline HTTP checks. For an active GPU test, `python probe_vm.py --inputs FOLDER` takes three local signed 16-bit mono 16 kHz PCM files named `prompt0.raw` through `prompt2.raw`. Omitting this flag uses Polly to generate synthetic prompts on the client.
4. Once the call works, run `python deploy_private.py seal` to remove setup access and make the model disk delete on termination. Run `python deploy_private.py watch` to clean up the other temporary resources. The GPU has a 45-minute boot timer and a 15-minute idle limit. The URL expires with the VM. To stop early, run `python deploy_private.py stop`. After failed launches, use the same stop command to clean up the temporary disks and security group. Provisioning, storage, traffic and inference have AWS costs.

## AWS WebRTC room with S3 signaling

For a single temporary cloud call use `deploy_rtc.py`. The browser connects directly to one EC2 instance running Pipecat, speech clients and the OpenSpline engine. Microphone, return audio, video and interruption events use WebRTC. A private S3 bucket serves the signed HTTPS invitation and exchanges the offer and answer when joining. No turn audio or generated frames pass through the bucket. After setup, the laptop running the deployment script is outside the conversation path.

Use the Linux environment and AWS configuration below. The caller also needs permission to create a dedicated temporary security group, authorize UDP port 41533 and delete the group. An IAM user with permission for STS GetFederationToken issues a short-lived session limited to Transcribe streaming, Polly synthesis and voice listing, and Bedrock inference and token counting. The worker does not receive the caller's AWS keys or desktop account database. Use the AWS voice or enter a Cartesia key for one call. Keep the private invitation file to yourself. Anyone with that link can join until the session ends.

```sh
python deploy_rtc.py start --invite "$HOME/Private-Hindi-Call.html"
python deploy_rtc.py watch
```

Open the invitation file after the watcher reports ready. Reopen the file to reconnect. The invitation is a temporary access credential. Do not commit, paste or publish it. The browser needs outbound UDP and microphone permission. There is no TURN relay. The VM shuts down after eight minutes between calls or approximately 30 minutes from startup. The watcher removes the bucket and the dedicated security group. To finish early, run `python deploy_rtc.py stop` and delete your invitation file.

Run `python check_rtc.py` for offline tests of speech resumption, synchronized playout and interrupted GPU requests. For a paid end-to-end test of an idle room, run `python probe_rtc.py --face asha --model fast` with the same environment as the launcher. Add `--provider turbo` to use GPU recognition. It sends synthesized questions over a WebRTC microphone track, overlaps the second prompt with the first reply, and measures decoded audio and video at the client. This tests network delivery. It excludes physical microphone and speaker buffering. A received video frame count does not measure lip-sync accuracy. Use the browser to verify appearance and sync.

**GPU speech · Kajal** runs Whisper large-v3-turbo on the EC2 GPU and sends the transcript to Bedrock for a reply. It starts decoding on short pauses and discards speculative answers when speech resumes. It limits each input to roughly 23 seconds. The model downloads from a pinned Hugging Face revision at startup. **AWS · Kajal** uses Amazon Transcribe in a separate process and supports incremental transcripts. Both use Amazon Polly for the voice. Cartesia uses its own recognition and speech services. If GPU speech has not finished loading, select AWS · Kajal.

Choose **Live · Lite 512** for speed or **Pro · 512** for more detail. Both use 512-pixel output. Live uses 16 frames at a time and targets 25 fps. Microphone input continues during playback. Speaking above the activity threshold clears queued playout. An early Hindi phrase boundary can occasionally cut a question short. A changed final transcript cancels the tentative reply. The browser's latency estimate measures from the last detected voice activity to the first audible response. Model time, recognition and network jitter vary. A sub-second response is a target.

The default region is Mumbai. The deployment tries g7e.2xlarge, g7.2xlarge, g6e.2xlarge and g6e.xlarge in that order. Use `RTC_REGION=us-east-1` with a matching AMI and subnets for a separate p5.4xlarge trial in Northern Virginia. Keep the same region throughout start, watch and stop. Review regional prices and quotas before launching.

## Run locally

Use Python 3.11 on Linux or WSL2. From this directory run

```sh
python3.11 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python server.py
```

1. Open [Hindi Studio](http://127.0.0.1:7861/) on the same computer. Create the single owner account. Use a unique password of at least 12 characters and keep it safe. There is no password recovery.
2. For Cartesia, open **Voice settings**, paste your [Cartesia key](https://play.cartesia.ai/keys), and save. Leave the voice ID empty for automatic Hindi voice selection or enter a Cartesia voice ID. The key is checked when you request speech.
3. Configure AWS credentials for Bedrock through the Boto3 credential chain or local CSV option below. Calls require permission for the Amazon Nova Micro APAC inference profile. The AWS speech option also needs Transcribe Streaming and Polly access in Mumbai. AWS Pro requires the additional EC2 and S3 settings below.

## Live call

For an **AWS Pro · 512** microphone call, open [Asha on Pro](http://127.0.0.1:7861/?call=asha&mode=pro) or [Maya on Pro](http://127.0.0.1:7861/?call=maya&mode=pro). These links select AWS speech. You can choose Cartesia before you start. If the GPU is offline, select **Start AWS Pro** and wait for it to load. Select **Start AWS Pro call**, allow microphone access and wait for **Listening**. Select **End call**, then **Stop GPU** to stop billing for the instance.

Pipecat groups synthesized speech into blocks of 16 video frames. The Pro worker renders at 512 × 512, keeps motion and audio history across blocks and sends back H.264 video. The local controller decodes it once, applies mild luminance sharpening and sends pixels over loopback in I420 or RGBA format. The browser schedules frames against the audio clock and limits the video to 512 CSS pixels. The resolution and playback rate appear under the portrait. Frame rate depends on a warmup measurement. Rendering at this resolution adds latency, and network delays can cause pauses. The GPU receives the portrait and synthetic speech. Your microphone audio goes to the selected speech service.

Open a microphone call with [Asha](http://127.0.0.1:7861/?call=asha) or [Maya](http://127.0.0.1:7861/?call=maya). These links select the live avatar and your configured Cartesia voice, or AWS speech if you have no Cartesia key. Maya requires the optional second portrait. For the quickest response, use [voice only with AWS Kajal](http://127.0.0.1:7861/?call=asha&mode=voice). The microphone stays off until you click **Start call**.

Choose **Microphone** and **Voice · fastest**, click **Start call**, then grant microphone access. Speak Hindi when you see **Listening**. Use headphones, especially if talking over the assistant. Interrupt a reply by speaking again or pressing **Interrupt**. **Mute mic** disables the microphone track and sends silence. **End call** releases the microphone and clears server-side conversation memory. The transcript remains visible until the next call, portrait change or sign-out. Idle calls close after three minutes.

| Voice | Recognition | Spoken replies |
| --- | --- | --- |
| Cartesia | [Ink-2 turn detection](https://docs.cartesia.ai/api-reference/stt/turns/websocket) | [Sonic 3.6 streaming](https://docs.cartesia.ai/api-reference/tts/sse) |
| AWS · Kajal | [Amazon Transcribe](https://docs.aws.amazon.com/transcribe/latest/dg/streaming-partial-results.html) | [Amazon Polly neural Hindi](https://docs.aws.amazon.com/polly/latest/dg/available-voices.html) |
| Edge Swara preview | Keyboard input only | Microsoft Edge |

The chosen speech provider receives your speech or text. AWS Bedrock receives the transcript and up to five recent exchanges via the APAC inference profile. Provider charges apply. The pipeline may start a tentative model request during a pause. It waits for final recognition and discards the draft if the words change. No provider switch occurs automatically.

One authenticated WebSocket per call drives the Pipecat processors for 16 kHz microphone input, Hindi transcription, [streaming Nova responses](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html), TTS and 24 kHz playback. Voice mode starts playback as the first PCM arrives. The time shown estimates the interval from the last above-threshold microphone packet to scheduled audio playback. Noise, device latency and network conditions affect it. Keyboard timing starts at submission. Model and speech times can overlap with transcription.

**Local avatar** uses a separate local Lite worker on 127.0.0.1 port 7863. It needs the upstream Linux or WSL2 runtime and Lite weights installed at `~/.local/share/openspline` or `STUDIO_OPEN_SPLINE`. The 352-pixel inference grid is tuned for a laptop GPU. The SDK streams audio into an OpenSpline session. Its browser player synchronizes speech with the actual video frames, adding latency. Use voice mode for the fastest replies.

Run `python check_call.py` for the offline WebSocket and interruption tests. They exercise the real Pipecat graph with simulated recognition, model and speech responses.

## Pro video

1. Type in Hindi or dictate with a supported browser. Dictation may send microphone audio to the browser's recognition service. Review the text before sending. Each render speaks the script you entered.
2. Select **Listen first**. The Cartesia path uses [Sonic 3.6](https://docs.cartesia.ai/api-reference/tts/bytes) and the [voices API](https://docs.cartesia.ai/api-reference/voices/list). The Edge Swara preview sends text to Microsoft.
3. Configure the GPU settings below and select **Start AWS Pro**. Wait for the model to load, select **Generate video**, and use **Download MP4** before changing portraits or signing out. The render synthesizes a new take. Use **Stop GPU** when finished.

Each turn accepts up to 360 characters and 30 seconds of speech. Pro generates a complete 25 fps MP4 before playback. The motion seed changes the random starting point for the model. The exact expression depends on the portrait, speech and seed.

## AWS configuration

This example uses one on-demand instance in ap-south-1. Live Pro starts a g6e.2xlarge with an L40S. Video export starts a g5.2xlarge if no GPU is active. Stop an export worker before switching to live Pro. Provide an AWS session through the usual Boto3 credential chain or an optional local credential CSV. Put the following settings in `~/.local/share/openspline-hindi/cloud.env` outside Git, with permissions 0600. Replace the example values. Choose an Amazon Deep Learning Base OSS Nvidia Driver GPU AMI for Ubuntu 22.04 x86-64, one or more public subnets and a security group in the same VPC with **no inbound rules** and outbound HTTPS.

```dotenv
STUDIO_ACCOUNT=your-aws-account-number
STUDIO_AMI=ami-replace
STUDIO_SUBNETS=subnet-replace,subnet-second
STUDIO_SG=sg-replace
# STUDIO_AWS_CSV=/absolute/path/to/credentials.csv
# STUDIO_MAYA=/absolute/path/to/a-second-authorized-portrait.png
# STUDIO_SAMPLE=/absolute/path/to/asha-preview.mp4
```

The caller needs permissions for EC2 image, instance and security group lookups, launching, tagging and terminating the GPU, and creating, securing and cleaning up the temporary S3 bucket. The worker downloads the repository's pinned CUDA dependencies and pinned Pro weights at startup.

The controller sends the portrait, audio and rendering settings to an expiring worker through a private S3 bucket. The worker uses short-lived signed URLs. The local account, Cartesia key and AWS credentials stay off the GPU. Launching starts a new billable instance with an encrypted 100 GiB root disk. Startup, storage, public IPv4 and transfers can incur charges. The controller removes media after a call closes or an export completes.

The worker requests shutdown after eight idle minutes once ready. A boot timer and the controller also limit runs to approximately 30 minutes. The instance is configured to [terminate on shutdown](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/Using_ChangingInstanceInitiatedShutdownBehavior.html) and delete its disk. Closing the browser alone leaves the controller running. Stop the worker before exiting. After a crash, reopen the controller to reconcile its local worker record. If network or permission failures prevent cleanup, check EC2 and S3 for resources with the prefix `os-hindi-pro-`. A bucket lifecycle rule expires leftover objects after one day.

## Local data and tests

The single-owner SQLite database is at `~/.local/share/openspline-hindi/owner.sqlite3` unless you set `STUDIO_HOME`. An Argon2id password derivation produces separate verifier and encryption keys. AES-GCM protects the stored Cartesia key. The session cookie is HTTP-only and same-site, and the in-memory session expires after an hour. Keep the service on loopback. This is a private desktop tool. Do not expose it directly on the public internet.

Run `python check_studio.py` inside the environment for local tests. They use a temporary database, a simulated Cartesia HTTP service and real Pipecat frames. No cloud credentials or paid calls are needed.

Asha is a fictional adult created with the built-in image generation tool using [this prompt](portrait-prompt.txt).
