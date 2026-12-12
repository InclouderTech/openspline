#!/bin/bash
set -euo pipefail
export UV_HTTP_TIMEOUT=300 UV_HTTP_RETRIES=5 UV_NO_MODIFY_PATH=1
export PYTHONPATH="$PWD/packages/server/src:$PWD/packages/python/src"
export HF_HUB_DISABLE_XET=1 HF_HUB_DOWNLOAD_TIMEOUT=150 HF_HUB_ETAG_TIMEOUT=30
export HF_HOME="$PWD/.cache/huggingface" HF_HUB_DISABLE_PROGRESS_BARS=1
export UV_CACHE_DIR="$PWD/.cache/uv" UV_PYTHON_INSTALL_DIR="$PWD/.tools/python"
python3 gpu/worker.py installing
curl -fsSL --retry 3 https://github.com/astral-sh/uv/releases/download/0.8.17/uv-x86_64-unknown-linux-gnu.tar.gz -o uv.tgz
tar -xzf uv.tgz --strip-components=1 uv-x86_64-unknown-linux-gnu/uv
./uv venv --no-project --python 3.11 .venv
./uv pip install --no-deps --require-hashes -r requirements/server.txt
python3 gpu/worker.py downloading
.venv/bin/python -m openspline_server.cli models --quality high &
model_pid=$!
cap=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader)
case "$cap" in 1[012].*) cuda=cu128 ;; *) cuda=cu126 ;; esac
./uv pip install --require-hashes --torch-backend "$cuda" -r requirements/server.txt -r "requirements/$cuda.txt"
wait "$model_pid" || .venv/bin/python -m openspline_server.cli models --quality high
python3 gpu/worker.py loading
exec .venv/bin/python -u gpu/worker.py
