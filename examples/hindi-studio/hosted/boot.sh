#!/bin/bash
set -euo pipefail
export UV_HTTP_TIMEOUT=300 UV_HTTP_RETRIES=5 UV_NO_MODIFY_PATH=1
export HF_HUB_DISABLE_XET=1 HF_HUB_DOWNLOAD_TIMEOUT=150 HF_HUB_ETAG_TIMEOUT=30
export HF_HOME="$PWD/.cache/huggingface" HF_HUB_DISABLE_PROGRESS_BARS=1
export UV_CACHE_DIR="$PWD/.cache/uv" UV_PYTHON_INSTALL_DIR="$PWD/.tools/python"
export PYTHONPATH="$PWD/packages/server/src:$PWD/packages/python/src:$PWD/gpu:$PWD"
export AWS_EC2_METADATA_DISABLED=true TOKENIZERS_PARALLELISM=false
export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1
python3 gpu/worker.py installing
curl -fsSL --retry 3 https://github.com/astral-sh/uv/releases/download/0.8.17/uv-x86_64-unknown-linux-gnu.tar.gz -o uv.tgz
tar -xzf uv.tgz --strip-components=1 uv-x86_64-unknown-linux-gnu/uv
./uv venv --no-project --python 3.11 .venv
./uv venv --no-project --python 3.11 .voice
./uv pip install --python .voice/bin/python -r voice.txt &
voice_pid=$!
./uv pip install --python .venv/bin/python --no-deps --require-hashes -r requirements/server.txt
python3 gpu/worker.py downloading
.venv/bin/python -m openspline_server.cli models --quality all &
model_pid=$!
cap=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader)
case "$cap" in 1[012].*) cuda=cu128 ;; *) cuda=cu126 ;; esac
./uv pip install --python .venv/bin/python --require-hashes --torch-backend "$cuda" -r requirements/server.txt -r "requirements/$cuda.txt"
wait "$model_pid" || .venv/bin/python -m openspline_server.cli models --quality all
wait "$voice_pid"
python3 gpu/worker.py loading
.venv/bin/python -u turbo.py &
speech_pid=$!
.venv/bin/python -u renderer.py &
render_pid=$!
trap 'kill "$render_pid" "$speech_pid" 2>/dev/null || true' EXIT
for attempt in $(seq 1 150); do
  if test -S gpu.sock; then break; fi
  kill -0 "$render_pid" || exit 1
  sleep 1
done
test -S gpu.sock
.voice/bin/python -u session.py
