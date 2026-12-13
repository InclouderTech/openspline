#!/bin/bash
set -eu
cd /opt/hindi
if [ "$(id -u)" = 0 ]; then
  for _ in $(seq 1 700); do
    test -f .installed && break
    sleep 1
  done
  test -f .installed
  if ! id hindi >/dev/null 2>&1; then
    useradd --system --no-create-home --home-dir /opt/hindi --shell /usr/sbin/nologin hindi
  fi
  if [ ! -e .permissions ]; then
    for path in .venv .voice .tools models packages ct;do
      if test -e "$path"; then
        chgrp -R hindi "$path"
        chmod -R g+rX "$path"
      fi
    done
    chgrp hindi /opt/hindi
    chmod 750 /opt/hindi
    touch .permissions
  fi
  chgrp -R hindi app asha.png maya.png access.sha256
  chmod -R g+rX app asha.png maya.png access.sha256
  mkdir -p /run/hindi
  for path in .venv .voice models packages app asha.png maya.png access.sha256; do
    ln -sfn "/opt/hindi/$path" "/run/hindi/$path"
  done
  chown hindi:hindi /run/hindi
  . app/instance.env
  runuser -u hindi -- /bin/bash /opt/hindi/app/run.sh
  if test "$ROOM_EXPIRES" != 0; then shutdown -P now; fi
  exit 0
fi
cd /run/hindi
export HOME="$PWD"
umask 077
export PYTHONPATH="$PWD/app:$PWD/packages/server/src:$PWD/packages/python/src"
export CUDA_VISIBLE_DEVICES=0 TOKENIZERS_PARALLELISM=false
export HF_HOME="$PWD/.cache/huggingface" WHISPER_PATH="$PWD/models/whisper"
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 AWS_EC2_METADATA_DISABLED=true
export OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1
export PYTHONDONTWRITEBYTECODE=1
export ROOM_EXPIRES BIND_IP ADVERTISE_IP
. app/instance.env
rm -f brain.sock speech.sock gpu.sock
.venv/bin/python -u app/brain.py >brain.log 2>&1 &
brain=$!
nv=/opt/hindi/.venv/lib/python3.11/site-packages/nvidia
PYTHONPATH="/opt/hindi/ct:$PYTHONPATH" LD_LIBRARY_PATH="$nv/cublas/lib:$nv/cudnn/lib:${LD_LIBRARY_PATH:-}" \
    .venv/bin/python -u app/turbo.py >speech.log 2>&1 &
speech=$!
.venv/bin/python -u app/renderer.py >render.log 2>&1 &
render=$!
trap 'kill "$brain" "$speech" "$render" 2>/dev/null || true' EXIT
for i in $(seq 1 200);do
 if test -S brain.sock && test -S speech.sock && test -S gpu.sock;then break;fi
 kill -0 "$brain" "$speech" "$render"
 sleep 1
done
test -S brain.sock && test -S speech.sock && test -S gpu.sock || exit 1
.voice/bin/python -u app/openai_brain.py &
provider=$!
trap 'kill "$provider" "$brain" "$speech" "$render" 2>/dev/null || true' EXIT
.voice/bin/python -u app/web.py
