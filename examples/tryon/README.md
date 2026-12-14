# Virtual fitting room

This example runs independently of the OpenSpline call service. It has two views.

* **Live mirror** at `/mirror/` tracks one person in the browser. Select **Start camera** or **Open video**. Keep head and shoes visible and face the camera. Step sideways or move nearer and farther away. Hold the right hand above the shoulder for 0.8 seconds for the next piece or the left for the previous piece. Lower both hands to rearm. The arrow keys also cycle items. The default preview uses a sample model with the camera off.
* **Photo studio** at `/` accepts a full-length photo, a camera still or a separate product photo. Choose the garment category and indicate if someone is wearing it. Use **Original** and **Try-on** to compare. Use one item per generation.

Select **Women** or **Men** in either view. This switches the model and available clothes without inferring gender. During playback you can fine-tune **Adjust width** separately for each piece.

**Fit to me** sends a single clean frame after a three-second countdown. Stand with your arms slightly away from your body. The video keeps playing while AWS fits the selected garment. The browser applies the fitted garment when ready. Use **View fitted photo** to see or download the original GPU result. **Clear fit** removes that piece's personal fit. Stopping video, leaving the page or hiding the tab clears all personal fits. If body landmarks are missing the generated still may be the only result available.

The live image is a pose-tracked 2D rendering of the fitted garment. It can show the original clothes around sleeves, necklines and hems. It works best with a fitted base layer, good light and a front-facing pose. Side views, crossing arms, crouching and turning away can cause misalignment. It cannot determine sizing or simulate 3D cloth. The sample models use precomputed renders.

## Architecture

* [Manuj Mehrotra's Virtual Fitting Room](https://github.com/MANUJMEHROTRA/real_time_model/tree/8332c3b67bee32b0122de1e0733043974f44b7b7) supplies the FastAPI application, catalog, pose integration, affine transforms and kiosk controls. The installer fetches the pinned Apache-2.0 source. The live page serves its license at `/mirror/LICENSE`. The adapter in `kiosk.py` assembles the modified frontend and runs FastAPI in process with an AWS-local backend. It replaces the upstream mock during startup, before serving requests. No external try-on provider is called.
* [MediaPipe Pose Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker/web_js) runs in video mode with browser GPU acceleration and a CPU fallback. The app serves the model and WebAssembly files on the same origin. `mirror.js` adds consent, local video input, smoothing, hand gestures and dress deformation at the shoulders, hips, knees and ankles. The anchors and preview masks are tuned for the [bundled samples](ASSETS.md).
* [FASHN VTON v1.5](https://github.com/fashn-AI/fashn-vton-1.5) runs on the server. Both views share a single CUDA pipeline, with one render allowed at a time. The sample cache uses seed 17 for the teal dress and kurta and 42 for the other garments. Personal studio renders use random seeds. Model downloads occur during installation.
* `fitted.py` extracts the garment mask and 12 DWPose joints from each fitted result. `wear.js` separates torso, sleeves and legs, then maps each section to the tracked joints in the current frame. The browser keeps private textures in memory. A GPU render runs once per requested fit.

## Install on a CUDA Linux VM

Use a dedicated unprivileged service account with a writable `/opt/tryon`. Place this directory at `/opt/tryon/app` and the uv executable at `/opt/tryon/uv`. Install curl and tar. The tested machine was an L40S with a CUDA 12.6 compatible driver. Allow network access during installation. Run these commands as the service account.

```sh
cd /opt/tryon
umask 077
bash app/install.sh
bash app/mirror.sh
.venv/bin/python - <<'PY'
import getpass, hashlib, pathlib
code = getpass.getpass("Private random access code (16 to 64 characters) ").strip()
if not 16 <= len(code) <= 64:
    raise SystemExit("Use a long random code")
pathlib.Path("app/access.sha256").write_text(hashlib.sha256(code.encode()).hexdigest())
PY
bash app/run.sh
```

The first run prepares seven sample results under `/opt/tryon/looks`. Serve `127.0.0.1:8096` using an HTTPS reverse proxy preserving the public Host and Origin headers. The shared code gate is intended for a limited demo. The session lasts four hours. Sign out on shared devices. The photo endpoint accepts still JPEG, PNG and WebP files up to 10 MB and 24 megapixels per image. Camera input and video playback stay on the device until a capture is requested. The app processes submitted images in memory. The reverse proxy handles HTTPS traffic, including the chosen snapshot. Avoid logging request bodies. Only the synthetic samples and their previews are public.

## Check

Run `node --test motion.test.cjs` for synthetic landmark and gesture tests. Check `/api/health` for `aws-fashn-v1.5` and `/api/catalog` for seven entries with garment masks and joints. Verify that signed-out requests to `/api/tryon` and `/fit` return 401 with valid origin and `X-Fitting: 1` headers. Try an MP4 in **Open video** to exercise the same frame loop without a webcam. The frame counter measures local pose processing and preview redraws. Server render time is separate.
