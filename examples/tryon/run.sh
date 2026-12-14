#!/bin/bash
set -eu
cd /opt/tryon
umask 077
export HOME=/opt/tryon HF_HOME=/opt/tryon/hub
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
export PYTHONDONTWRITEBYTECODE=1 OMP_NUM_THREADS=2 MKL_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1
export CUDA_VISIBLE_DEVICES=0
exec .venv/bin/python -u "app/${1:-server}.py"
