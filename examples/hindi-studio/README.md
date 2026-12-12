# Hindi Studio

Give Asha a Hindi script and export a talking portrait with the Pro model. The page runs on your computer. The GPU starts only when you select **Start AWS Pro**. Synthesizing audio alone uses no GPU.

<img src="asha.png" width="260" alt="Asha, the fictional Hindi Studio avatar">

## Run locally

Use Python 3.11 on Linux or WSL2. From this directory run

```sh
python3.11 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python server.py
```

1. Open [Hindi Studio](http://127.0.0.1:7861/) on the same computer. Create the single owner account. Use a unique password of at least 12 characters and keep it safe. There is no password recovery.
2. Open **Voice settings**, paste your [Cartesia key](https://play.cartesia.ai/keys), and save. Leave the voice ID empty for automatic Hindi voice selection or enter a Cartesia voice ID. The key is checked by the provider when you request audio.
3. Type in Hindi or dictate with a supported browser. Dictation may send microphone audio to the browser's recognition service. Review the text before sending. Each turn speaks the text you entered.
4. Select **Listen first**. Pipecat passes the script to the selected speech provider and collects 24 kHz mono audio. The Cartesia path uses [Sonic 3.6](https://docs.cartesia.ai/api-reference/tts/bytes) and the [voices API](https://docs.cartesia.ai/api-reference/voices/list). The separate Edge Swara preview sends text to Microsoft. A Cartesia failure never triggers a provider switch.
5. For video, configure AWS below, then select **Start AWS Pro**. Wait for the model to load, select **Generate video**, and use **Download MP4** before changing portraits or signing out. The render synthesizes a new take. Provider usage and AWS charges apply. Use **Stop GPU** when finished.

Each turn accepts up to 360 characters and 30 seconds of speech. Pro generates a complete 25 fps MP4 before playback. The motion seed changes the random starting point for the model. The exact expression depends on the portrait, speech and seed.

## AWS configuration

This example uses one on-demand g5.2xlarge in ap-south-1. Provide an AWS session through the usual Boto3 credential chain or an optional local credential CSV. Put the following settings in `~/.local/share/openspline-hindi/cloud.env` outside Git, with permissions 0600. Replace the example values. Choose an Amazon Deep Learning Base OSS Nvidia Driver GPU AMI for Ubuntu 22.04 x86-64, one or more public subnets and a security group in the same VPC with **no inbound rules** and outbound HTTPS.

```dotenv
STUDIO_ACCOUNT=your-aws-account-number
STUDIO_AMI=ami-replace
STUDIO_SUBNETS=subnet-replace,subnet-second
STUDIO_SG=sg-replace
# STUDIO_AWS_CSV=/absolute/path/to/credentials.csv
# STUDIO_MAYA=/absolute/path/to/a-second-authorized-portrait.png
# STUDIO_SAMPLE=/absolute/path/to/asha-preview.mp4
```

The caller needs permissions for EC2 image, instance and security group lookups, launching, tagging and terminating the GPU, and creating, securing and cleaning up the temporary S3 bucket. The worker uses the repository's pinned CUDA 12.6 dependencies and pinned Pro weights. The first start downloads both.

The controller sends the portrait, audio and rendering settings to an expiring worker through a private S3 bucket. The worker uses short-lived signed URLs. The local account, Cartesia key and AWS credentials stay off the GPU. Launching starts a new billable instance with an encrypted 100 GiB root disk. Startup, storage, public IPv4 and transfers can incur charges. The controller removes job media after delivery.

The worker requests shutdown after eight idle minutes once ready. A boot timer and the controller also limit runs to approximately 30 minutes. The instance is configured to [terminate on shutdown](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/Using_ChangingInstanceInitiatedShutdownBehavior.html) and delete its disk. Closing the browser alone leaves the controller running. Stop the worker before exiting. After a crash, reopen the controller to reconcile its local worker record. If network or permission failures prevent cleanup, check EC2 and S3 for resources with the prefix `os-hindi-pro-`. A bucket lifecycle rule expires leftover objects after one day.

## Local data and tests

The single-owner SQLite database is at `~/.local/share/openspline-hindi/owner.sqlite3` unless you set `STUDIO_HOME`. An Argon2id password derivation produces separate verifier and encryption keys. AES-GCM protects the stored Cartesia key. The session cookie is HTTP-only and same-site, and the in-memory session expires after an hour. Keep the service on loopback. This is a private desktop tool. Do not expose it directly on the public internet.

Run `python check_studio.py` inside the environment for local tests. They use a temporary database, a simulated Cartesia HTTP service and real Pipecat frames. No cloud credentials or paid calls are needed.

Asha is a fictional adult created with the built-in image generation tool using [this prompt](portrait-prompt.txt).
