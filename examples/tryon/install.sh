#!/usr/bin/env bash
# Run as the isolated tryon service account. A private uv installation is expected.
set -euo pipefail
cd /opt/tryon
export HOME=$PWD UV_CACHE_DIR=$PWD/.cache/uv UV_PYTHON_INSTALL_DIR=$PWD/python
export HF_HOME=$PWD/hub HF_HUB_DISABLE_XET=1 UV_HTTP_TIMEOUT=240 HF_HUB_DOWNLOAD_TIMEOUT=240
export OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1
commit=194a30deb69ebf9acc445a13a8695a0d85aa16ea
if ! test -e upstream/pyproject.toml; then
  curl -fsSL --retry 3 "https://codeload.github.com/fashn-AI/fashn-vton-1.5/tar.gz/$commit" -o code.tar.gz
  mkdir -p upstream
  tar -xzf code.tar.gz -C upstream --strip-components=1
fi
if ! test -x .venv/bin/python; then ./uv venv --python 3.11 --no-project .venv; fi
./uv pip install --python .venv/bin/python 'huggingface-hub>=0.34,<1' 'aiohttp>=3.12,<4' 'pillow>=11,<13'
.venv/bin/python -u - <<'PY' >weights.log 2>&1 &
from huggingface_hub import hf_hub_download
for repo,name,path in [('fashn-ai/fashn-vton-1.5','model.safetensors','weights'),('fashn-ai/DWPose','yolox_l.onnx','weights/dwpose'),('fashn-ai/DWPose','dw-ll_ucoco_384.onnx','weights/dwpose')]:
    hf_hub_download(repo_id=repo,filename=name,local_dir=path)
    print('Ready',name)
PY
weights=$!
./uv pip install --python .venv/bin/python torch==2.7.1 torchvision==0.22.1 --index-url https://download.pytorch.org/whl/cu126
./uv pip install --python .venv/bin/python ./upstream 'transformers>=4.52,<5' 'huggingface-hub<1' 'onnxruntime-gpu>=1.21,<1.24' 'numpy<2.4'
wait "$weights"
.venv/bin/python -u upstream/scripts/download_weights.py --weights-dir weights
.venv/bin/python -c 'import torch, fashn_vton; print("Ready",torch.cuda.get_device_name(0))'
