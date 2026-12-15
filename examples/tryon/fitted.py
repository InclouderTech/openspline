"""Garment-only segmentation and body landmarks for a previously fitted look."""
from io import BytesIO
from engine import decode


def coverage_runs(before, after, parts, *, arms=None, background=None, short=False):
    """Include removed fabric, e.g. a turned-up collar outside the new polo."""
    import numpy as np
    if before.ndim != 2 or after.shape != before.shape:
        return None
    target = np.isin(after, parts)
    original = np.isin(before, parts)
    h, w = before.shape
    rows = original.sum(axis=1)
    visible = np.flatnonzero(rows > rows.max() * .06)
    if background is not None and len(visible):
        # Preserve gaps between the arm and hip. The generator sometimes
        # draws a dark continuation of a short sleeve down to the thigh.
        # Allow a few pixels at the seam for parser noise and new drape.
        from PIL import Image, ImageFilter
        radius = max(2, round(min(h, w) * .006))
        def dilate(mask, size):
            image = Image.fromarray(mask.astype("uint8"))
            return np.asarray(image.filter(ImageFilter.MaxFilter(2 * size + 1))) != 0

        near = dilate(original, radius)
        keep = (before != background) | near
        top, bottom = visible[[0, -1]]
        if short:
            # A short sleeve should stop near the source cuff. Allow a
            # looser fit on the body and preserve a longer central hem.
            keep &= dilate(original, radius * 3)
        # The collar rises above a crew neck into the original background.
        # Let the generated silhouette define that part of the neckline.
        keep[:top + round(.22 * (bottom - top))] = True
        target &= keep
    if target.mean() < .008:
        return None
    replaced = original & ~target
    # A shorter cuff can reveal a wider arm than the original silhouette.
    # Fill the resulting holes without freezing moving hands or the face.
    if arms is not None and background is not None and len(visible):
        uncovered = (before == background) & (after == arms)
        uncovered[bottom + 1:] = False
        replaced |= uncovered

    def runs(mask):
        return np.flatnonzero(np.diff(np.r_[False, mask.ravel(), False])).tolist()

    return dict(width=w, height=h, fabric=runs(target), replaced=runs(replaced))


def live_top(pipeline, person, data, short=False):
    """Independent of the full-body pose solver, including for webcam crops."""
    import numpy as np
    from PIL import Image
    from fashn_human_parser import LABELS_TO_IDS
    fitted = decode(BytesIO(data))
    before = person.resize(fitted.size, Image.Resampling.LANCZOS)
    labels = [LABELS_TO_IDS[name] for name in ("top", "dress", "scarf")]
    return coverage_runs(pipeline.hp_model.predict(np.asarray(before)),
                         pipeline.hp_model.predict(np.asarray(fitted)), labels,
                         arms=LABELS_TO_IDS["arms"], background=LABELS_TO_IDS["background"],
                         short=short)


def describe(pipeline, data, category):
    import numpy as np
    from fashn_human_parser import LABELS_TO_IDS

    image = np.asarray(decode(BytesIO(data)))
    h,w = image.shape[:2]
    pose = pipeline.pose_model(image[...,::-1])["bodies"]
    if not len(pose["subset"]):
        return None
    # OpenPose right then left arm, followed by right then left leg.
    coords = pose["candidate"][[2,3,4,5,6,7,8,9,10,11,12,13],:2]
    if not np.isfinite(coords).all() or (coords<0).any() or (coords>1).any():
        return None
    if coords[3,0]-coords[0,0]<.085 or coords[6,1]-coords[0,1]<.09:
        return None
    labels = pipeline.hp_model.predict(image)
    parts = {"tops":["top","dress","scarf"], "bottoms":["pants","skirt","belt"],
             "one-pieces":["top","dress","skirt","belt"]}[category]
    mask = np.isin(labels, [LABELS_TO_IDS[name] for name in parts])
    if mask.shape!=(h,w) or mask.mean()<.008:
        return None
    # Compact binary runs, only the selected apparel is drawn by the browser.
    runs = np.flatnonzero(np.diff(np.r_[False,mask.ravel(),False])).tolist()
    return {"width":w, "height":h, "runs":runs, "joints":np.round(coords*[w,h],2).tolist()}
