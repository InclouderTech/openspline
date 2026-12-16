# Virtual fitting room

Sign in at `/` with a fitting-room username and password. The same account opens both views. Sign out before handing the device to someone else. The fitting room runs independently of the OpenSpline call service.

* **Fitting room** at `/` or `/mirror/` opens a dressed 3D mannequin. Drag the figure, focus it and use the left and right arrow keys, or select **Front**, **Side** or **Back**. Use **More options** for **Inspect garment in 3D**, **See on model**, the photo studio or sign-out. WebGL 2 is required for 3D. The camera stays off until you choose a camera action. When WebGL is unavailable, the opening view uses the sample photo.
* **Photo studio** at `/?mode=photo` accepts a full-length photo, a camera still or a separate product photo. Choose the garment category and indicate if someone is wearing it. Use **Original** and **Try-on** to compare. Use one item per generation.

### Add a product

Choose **Photo** or **Live video** on the opening screen. Use **Continue with** for the displayed garment. To change it, choose **Upload product images** or paste a public HTTPS product or image link and select **Fetch**. In the photo studio, use **Upload product images or add a link**. During a fitting, **+ Link** opens the same picker.

Add two or three clear images of the same garment, together or one at a time. A single image also works. The browser compares edge detail, clipped exposure and color similarity in the central area to suggest a reference. This is a heuristic and cannot tell front from back. Choose the clearest front view, check the category, photo style and sleeve length, and select **Continue to camera**. Only the selected image goes into the fitting model. The other views are not combined with it.

For a new garment the mirror first prepares a sample on the GPU. The matching Myntra link for the optional Roadster demo reuses the saved reference and existing sample with its default settings. If a shop requires a login, loads photos dynamically or blocks automated requests, use the upload option. The photo studio can use the selected garment directly. The mirror keeps one temporary imported item and clears its prior fits on replacement. Opening the other view in the same tab transfers only the selected garment via session storage. The receiving page consumes it once within 30 seconds.

The signed-in `/api/product` endpoint requests public HTTPS URLs from AWS. Avoid personal or signed links. The service checks every redirect and resolves only public IPv4 addresses. It extracts up to three gallery images from public metadata or the Myntra gallery, then decodes and re-encodes them as JPEGs. `/api/linked` accepts an image and garment settings and shares the GPU slot with built-in looks. The retailer receives the product request. The portrait stays separate from that request.

### Try on an outfit

After choosing a garment, select waist up or full body for a top. Dresses, kurtas and bottoms use full body. Choose **Open camera** or **Start live video** to request camera permission. The mirror checks framing on-device while you line up a still. The photo studio shows the chosen directions. Keep your hands clear of the garment and face the light.

For a camera photo, choose **Capture & fit** to send one frame to the Mumbai GPU, or **Photo only** to capture locally. Both actions close the camera and support a three-second timer. **Upload my photo** loads a file locally. Use **Try it on** to fit the selected garment to an existing photo. A head-and-shoulders crop can work for tops. Include your full body when trying on a dress or trousers.

The photo stays on screen while the GPU works. **Show original** and **Show fit** switch between the two images. **Save fit** downloads the displayed result at its native resolution. Camera shots follow the mirrored view. **Try again** sends the original for a different version. It replaces the current fit only after a successful render, so save the first version if you want both. **Change photo** opens the file picker for an uploaded picture. **Retake** opens the camera for a camera shot. Choose another garment and select **Try it on** to generate another look. Returning to a completed look reuses the result. A retake, **Back to looks**, or hiding the page clears the images from the fitting room.

**Live video** tracks movement once you confirm framing. **Choose a video** runs the same preview on a local clip. Choose **Take photo** during playback to freeze a frame for repeated outfit changes. Keep head and shoes visible for a full outfit. Try a slow turn or step sideways. Hold the right hand above the shoulder for 0.8 seconds for the next piece or the left for the previous piece. Lower both hands to rearm. The arrow keys also cycle items when focus is outside the 3D figure.

Select **Women** or **Men** in either view. This switches the model and available clothes without inferring gender. During playback you can fine-tune **Adjust width** separately for each piece.

**Hide controls** expands the preview and reduces the controls. Use `/mirror/?demo=polo` or `/mirror/?demo=dress` to open directly on a sample. **Full screen** hides the catalog. Swipe across the picture or use the arrow keys to switch garments. **Show controls** brings back the catalog. The mirror uses the browser window if full screen is unavailable. A presentation crop keeps visible landmarks in frame and uses the edge colors of the video to fill excess space. Only the display changes. Tracking and capture use the original frame.

On narrow phones, open **Adjust fit** for width, pose guides, turns and gesture controls. With both shoulders and the face visible, **Upper body** gives a close-up preview of a top when the hips are out of frame. It estimates the garment length from the shoulders. If a shoulder goes out of frame, the garment disappears until tracking recovers. For a full-length garment or **Fit to me**, step back until your head and shoes are visible.

**Pose guides** shows the joints used to fit the garment. **Outline tracked** means the mirror has also measured the visible silhouette. **Pose only** uses joint positions when the outline is unreliable. With **3D turns** enabled, the mirror uses shoulder and hip depth to switch to a textured 3D garment as you turn. Turn back toward the camera before requesting a new fit.

**View in 3D** opens a separate garment viewer with the current fit or sample. Drag horizontally to rotate and vertically to tilt, or focus the garment and press the arrow keys. Select **Front**, **Side** or **Back** for preset views. **Zoom** adjusts magnification. Close the viewer to resume live tracking. The 3D controls require WebGL 2. The front-facing mirror can also run without it.

For a polo or another top, choose **Fit to me**. Keep your face and shoulders in frame and lower your hands. A waist-up shot gives the best coverage when you move. The camera can also fit a close portrait. For dresses, kurtas and trousers, show your full body and choose **Fit with timer** or **Fit to me**. Stand facing forward with your arms slightly apart. After three consecutive seconds in a valid pose, the app sends one photo to AWS. Leaving the pose restarts the countdown. **Cancel** or a 45-second timeout ends the request before upload. The video keeps playing while AWS fits the selected garment. The browser applies the fitted garment when ready. Use **View fitted photo** to see or download the original GPU result. **Clear fit** removes that piece's personal fit. Stopping video, leaving the page or hiding the tab clears all personal fits. If body landmarks are missing the generated still may be the only result available.

When **Live try-on** appears, the front view tracks the fitted top with the camera. The frame rate measures preview redraws on your device. Only the selected frame goes to AWS. Choose **Refit** after changing distance substantially, especially if the first photo cut off the shirt. Video keeps playing during a refit. A basic browser without WebGL 2 can follow the shoulders but loses the individual sleeve adjustments and live edge correction.

The front view uses the fitted photo and the joint positions. The turning view uses a mesh with estimated depth, sides and back derived from the visible fabric. The visible outline includes the clothing already worn. Use a fitted base layer and even light. Loose sleeves, crossed arms, crouching, fast movement or facing away can expose the original clothes or stretch the texture. The model estimates appearance only. It does not simulate fabric physics or predict retail sizes. The sample models use precomputed renders.

## Architecture

* `/api/tryon?live=1` requests two additional masks for a top. `fitted.py` compares clothing in the original and fitted images, including old cuffs and collars that the new garment leaves exposed. `personal.js` applies the replacement to a connected WebGL mesh, using the captured pose as its reference. The local segmentation can extend coverage onto clothing near the edge and preserve gaps around the arms. Returning to the same item reuses that fit until the video ends or the tab is hidden. Significant turns use the estimated 3D view. An upper-body fit without full-body joints uses the sample for that view.
* In an upper-body preview, two reliable silhouette measurements can refine the fit. Rows that hit the camera edge are discarded. For close portraits a vertical mask scan on both shoulders aligns a connected shirt texture while the elbows are outside the frame. When arms are visible, the short-sleeve preview uses the detected transition between clothing and skin to refine the cuff length. A separate collar adjustment limits the rise toward the chin. A cuff separated from the torso moves with its own arm.
* `foreground-worker.js` runs the [selfie multiclass segmenter](https://ai.google.dev/edge/mediapipe/solutions/vision/image_segmenter/index) and [object detector](https://ai.google.dev/edge/mediapipe/solutions/vision/object_detector/web_js) in the browser with one crop in flight. `foreground.js` compares the result to the current frame and restores detail from live video near the face and hands. An edge check can recover an upright dark phone against light clothing between detections. The front view and 3D turns share this compositing step. Phones held at an angle, low contrast, motion blur and overlapping hands can still cause errors.
* [Manuj Mehrotra's Virtual Fitting Room](https://github.com/MANUJMEHROTRA/real_time_model/tree/8332c3b67bee32b0122de1e0733043974f44b7b7) supplies the FastAPI application, catalog, pose integration, affine transforms and kiosk controls. The installer fetches the pinned Apache-2.0 source. The live page serves its license at `/mirror/LICENSE`. The adapter in `kiosk.py` assembles the modified frontend and runs FastAPI in process with an AWS-local backend. It replaces the upstream mock during startup, before serving requests. No external try-on provider is called.
* [MediaPipe Pose Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker/web_js) runs in video mode with browser GPU acceleration and a CPU fallback. The app serves the model and WebAssembly files on the same origin. `mirror.js` runs detection on a copy with a maximum long side of 704 pixels. The preview and capture use the original video. `outline.js` samples the [segmentation mask](https://ai.google.dev/edge/api/mediapipe/js/tasks-vision.poselandmarkerresult) up to ten times per second, filters torso and limb proportions and selects a portrait crop. The anchors and preview masks are tuned for the [bundled samples](ASSETS.md).
* `volume.js` creates a textured garment mesh from the masked fit. The inspector rotates the garment in WebGL. During playback the shoulder and hip axes control the orientation of the torso, the limbs follow the joints and the depth buffer accounts for overlap. The tracker retains frontal proportions through turns and uses the projected silhouette for limited corrections. Only the browser renders the live preview.
* [FASHN VTON v1.5](https://github.com/fashn-AI/fashn-vton-1.5) runs on the server. Both views share a single CUDA pipeline, with one render allowed at a time. The sample cache uses seed 17 for the teal dress and kurta and 42 for the other garments. Personal studio renders use random seeds. Model downloads occur during installation.
* `photo_fit.py` compares clothing in the original photo with the GPU result for both the studio and the mirror. The selection includes the old garment and its replacement. The app keeps the original face, hair, hands and surrounding scene where the masks allow. A transition at the neck and arms helps match skin tones. An uploaded image can retain its original detail outside the fitted area up to 1728 pixels on the long side. Fabric detail is limited by the model output. Errors in the masks can leave small seams, especially around hands and loose sleeves.
* `fitted.py` extracts the garment mask and 12 DWPose joints from each fitted result. `wear.js` separates torso, sleeves and legs, then maps each section to the tracked joints in the current frame. The browser keeps private textures in memory. Photo mode uses the complete generated image even when the model returns no joints. It does not apply live textures on top of that image. A GPU render runs once per requested fit.

## Install on a CUDA Linux VM

Use a dedicated unprivileged service account with a writable `/opt/tryon`. Place this directory at `/opt/tryon/app` and the uv executable at `/opt/tryon/uv`. Install curl and tar. The tested machine was an L40S with a CUDA 12.6 compatible driver. Allow network access during installation. Run these commands as the service account.

```sh
cd /opt/tryon
umask 077
bash app/install.sh
bash app/mirror.sh
.venv/bin/python app/accounts.py demo
bash app/run.sh
```

The account command prompts for a new password. Use a password manager to generate at least 16 characters. The service keeps per-user salts and scrypt hashes in `/opt/tryon/accounts.sqlite3`. Repeat the command with a new username to add an account or an existing username to reset its password. Restart the fitting-room service to revoke all sessions. The signed-in browser gets a secure HTTP-only cookie for 12 hours. The server checks sessions on protected routes and limits failed sign-ins to 12 per minute across the demo.

The first run prepares seven sample results under `/opt/tryon/looks`. Serve `127.0.0.1:8096` using an HTTPS proxy that preserves the public Host, Origin, cookies and X-Fitting headers. Disable proxy caching and avoid logging request bodies. In AWS, use an [EC2 VPC origin for CloudFront](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html). Allow port 8096 only from the CloudFront service security group. Forward viewer headers, cookies and query strings, require HTTPS from viewers, allow POST and add a randomly generated origin header named `X-Drape-Edge`. Keep its value private. Create `/opt/tryon/edge.json` with permissions 0600 before startup.

```json
{
  "domain": "your-distribution.cloudfront.net",
  "address": "PRIVATE_IPV4_OF_THIS_VM",
  "secret": "SAME_RANDOM_ORIGIN_HEADER_VALUE_AT_LEAST_32_CHARACTERS"
}
```

With this file, the app also listens on the VM's private address and requires the configured Host and origin header. Existing loopback links to the app redirect to the AWS sign-in page. Public resources are limited to sign-in, its sample photo and script, session status, sign-out and health checks.

For a persistent AWS installation with the `tryon` service account, create the account database and edge configuration first. Use the following commands from `/opt/tryon` in place of a foreground run.

```sh
sudo install -m 0644 app/tryon-web.service /etc/systemd/system/tryon-web.service
sudo systemctl daemon-reload
sudo systemctl enable --now tryon-web
```

The photo endpoint accepts still JPEG, PNG and WebP files up to 10 MB and 24 megapixels per image. Camera and video playback stay on the device until a capture is requested. The app processes submitted images in memory. The HTTPS proxy handles the selected snapshot.

## Optional retail demo

The [Roadster black polo on Myntra](https://www.myntra.com/tshirts/roadster/the-roadster-lifestyle-co-men-black-solid-polo-collar-pure-cotton-t-shirt/9972767/buy) is product 9972767. The reference is the third gallery photograph with the shirt on a model. Keep this input outside the web root and source repository. To enable the item, provide the reference as `/opt/tryon/retail/9972767.jpg` readable by the service account before startup. The installer copies `catalog.json` to the upstream room. Refresh that copy when upgrading an existing installation. The service generates an eighth sample using the model-photo input mode. Without the reference the seven bundled items still work.

Open `/mirror/?collection=men&demo=roadster` for the live view or `/?collection=men&demo=roadster` for the photo studio. Both offer **View on Myntra**. Product availability and prices are on the linked page. Only an AI approximation is shown in the demo. Embroidery, lettering and cuff position may differ from the product. A camera mirror reverses lettering.

## Check

Run `.venv/bin/python -m unittest discover -s app -p 'test_*.py'` from `/opt/tryon` to check access controls, live masks and photo compositing without the GPU. Run `node --test motion.test.cjs outline.test.cjs volume.test.cjs presentation.test.cjs foreground.test.cjs showroom.test.cjs login.test.cjs personal.test.cjs` from the app directory to check the interface, tracking, camera and photo exports.

Check `/api/health` for `aws-fashn-v1.5` and, after sign-in, `/api/catalog` for seven bundled entries with garment masks and joints, plus the optional Roadster item when installed. Verify that signed-out requests to `/api/product`, `/api/linked`, `/api/tryon` and `/fit` return 401 with valid origin and `X-Fitting: 1` headers. Try an MP4 in **Choose a video** to exercise the same frame loop without a webcam. The frame counter measures local pose processing and preview redraws. Server render time is separate.
