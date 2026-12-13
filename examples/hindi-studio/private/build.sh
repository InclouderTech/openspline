#!/bin/bash
# Run once on an empty CPU builder. No incoming rules, credentials or user data.
set -euo pipefail
umask 077
stage=init
say(){ echo "ROOM_BUILD $*" >/dev/console; }
finish(){
  rc=$?
  trap - EXIT
  if [ "$rc" -ne 0 ]; then
    say "failed $stage $rc"
    tail -c 1600 /var/log/offline-build.log | sed -E 's/https?:[^ ]*/[URL]/g' >/dev/console
  fi
  sync
  shutdown -P now
}
trap finish EXIT
exec >/var/log/offline-build.log 2>&1
shutdown -P +24
say starting
# The extra empty encrypted volume is identified by its exact volume ID.
for i in $(seq 1 100); do
 disk=/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_VOLUME_SERIAL
 test -b "$disk" && break
 sleep 1
done
test -b "$disk"
test -z "$(blkid -s TYPE -o value "$disk" || true)"
mkfs.ext4 -q -L HindiRuntime "$disk"
mkdir -p /opt/hindi
mount "$disk" /opt/hindi
cd /opt/hindi
export UV_HTTP_TIMEOUT=300 UV_HTTP_RETRIES=4 UV_PYTHON_INSTALL_DIR="$PWD/.tools/python"
export UV_CACHE_DIR="$PWD/cache-uv" HF_HOME="$PWD/.cache/huggingface" HF_HUB_DISABLE_XET=1
export HF_HUB_DOWNLOAD_TIMEOUT=150 HF_HUB_ETAG_TIMEOUT=30 HF_HUB_DISABLE_PROGRESS_BARS=1
export PYTHONPATH="$PWD/packages/server/src:$PWD/packages/python/src"
stage=source
curl -fsSL --retry 4 'https://codeload.github.com/InclouderTech/openspline/tar.gz/a8233a1cffebe9efe974331cbfc1dd85627d1cee' -o /tmp/public.tgz
echo 'e0b6fd1fcc1bbb2bc998a832ab74e6544bced79984ebe042a755e6c9b853c66d  /tmp/public.tgz' | sha256sum -c -
tar -xzf /tmp/public.tgz --strip-components=1 --wildcards '*/requirements/*' '*/packages/server/src/*' '*/packages/python/src/*' '*/examples/hindi-studio/requirements.txt'
curl -fsSL --retry 4 'https://github.com/astral-sh/uv/releases/download/0.8.17/uv-x86_64-unknown-linux-gnu.tar.gz' -o /tmp/uv.tgz
tar -xzf /tmp/uv.tgz --strip-components=1 uv-x86_64-unknown-linux-gnu/uv
stage=packages
say packages
./uv venv --no-project --python 3.11 .venv
./uv venv --no-project --python 3.11 .voice
sed '/^\.\.\/\.\.\/packages/,$d' examples/hindi-studio/requirements.txt > voice.txt
./uv pip install --python .voice/bin/python -r voice.txt piper-tts==1.9.1 &
voice=$!
./uv pip install --python .venv/bin/python --no-deps --require-hashes -r requirements/server.txt
stage=models
say models
cat >/tmp/get.py <<'PY'
from huggingface_hub import snapshot_download
import concurrent.futures
import time
def get(job):
    repo,rev,allow,local=job
    for i in range(3):
        try:
            snapshot_download(repo,revision=rev,allow_patterns=allow,local_dir=local,max_workers=3)
            return
        except Exception:
            if i==2:raise
            time.sleep(2)
jobs=[
 ("Qwen/Qwen3-4B-Instruct-2507","cdbee75f17c01a7cc42f958dc650907174af0554",["*.json","*.safetensors","merges.txt","LICENSE"],"models/llm"),
 ("openai/whisper-large-v3-turbo","41f01f3fe87f28c78e2fbf8b568835947dd65ed9",["*.json","*.safetensors","merges.txt","*.tiktoken"],"models/whisper"),
 ("rhasspy/piper-voices","787e2bde51f316fdd6727dbe37b765f37c766413",["hi/hi_IN/priyamvada/medium/*"],"models/voice")]
with concurrent.futures.ThreadPoolExecutor(3) as t:list(t.map(get,jobs))
PY
.venv/bin/python /tmp/get.py &
extra=$!
.venv/bin/python -m openspline_server.cli models --quality all &
models=$!
cuda=cu126
if command -v nvidia-smi >/dev/null; then
  case "$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader)" in 1[012].*) cuda=cu128;; esac
fi
./uv pip install --python .venv/bin/python --require-hashes --torch-backend "$cuda" -r requirements/server.txt -r "requirements/$cuda.txt"
stage=voice
wait "$voice"
.voice/bin/python -c 'from piper import PiperVoice; import aiortc, av'
say voice
stage=recognition
wait "$extra"
stage=avatars
wait "$models" || .venv/bin/python -m openspline_server.cli models --quality all
stage=verify
.venv/bin/python -c 'from transformers import WhisperProcessor, AutoModelForCausalLM; WhisperProcessor.from_pretrained("models/whisper",local_files_only=True)'
stage=fastspeech
./uv pip install --python .venv/bin/python --target "$PWD/ct" --no-deps ctranslate2==4.6.0
PYTHONPATH="$PWD/ct" HF_HUB_OFFLINE=1 OMP_NUM_THREADS=2 .venv/bin/python -m ctranslate2.converters.transformers --model models/whisper --output_dir models/ct2 --quantization float16 --copy_files tokenizer.json preprocessor_config.json
.voice/bin/python -c 'from piper import PiperVoice; import glob; v=PiperVoice.load(glob.glob("models/voice/hi/hi_IN/*/*/*.onnx")[0]); assert next(v.synthesize("नमस्ते।")).audio_int16_bytes'
./uv cache clean || true
touch .installed
sync
say complete
