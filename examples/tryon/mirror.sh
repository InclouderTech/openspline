#!/usr/bin/env bash
# Install the kiosk alongside the existing photo service under the same restricted account.
set -euo pipefail
cd /opt/tryon
export HOME=$PWD UV_CACHE_DIR=$PWD/.cache/uv UV_PYTHON_INSTALL_DIR=$PWD/python
./uv pip install --python .venv/bin/python 'fastapi>=0.115,<1' 'python-dotenv>=1,<2' 'httpx>=0.27,<0.29'
mkdir -p mirror/room
cd mirror
fetch_checked() {
  if ! echo "$2  $1" | sha256sum --check --status; then
    curl -fsSL --retry 3 "$3" -o "$1"
    echo "$2  $1" | sha256sum --check
  fi
}
fetch_checked room.tgz ae831634c761e71399ac43aa116b81b4a35de434c7fe8c6558f8f73c408495bb \
  https://codeload.github.com/MANUJMEHROTRA/real_time_model/tar.gz/8332c3b67bee32b0122de1e0733043974f44b7b7
fetch_checked vision.tgz ee318eaa3d42230aa10910d114faf2a488c577c4e4d33c7cb04126924aca505f \
  https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-1.0.1.tgz
fetch_checked pose.task 59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a \
  https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task
fetch_checked layers.tflite c6748b1253a99067ef71f7e26ca71096cd449baefa8f101900ea23016507e0e0 \
  https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/1/selfie_multiclass_256x256.tflite
fetch_checked objects.tflite 0720bf247bd76e6594ea28fa9c6f7c5242be774818997dbbeffc4da460c723bb \
  https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite
tar -xzf room.tgz --strip-components=1 -C room
tar -xzf vision.tgz --strip-components=1 package/wasm package/vision_bundle.mjs
cp ../app/catalog.json room/catalog/catalog.json
