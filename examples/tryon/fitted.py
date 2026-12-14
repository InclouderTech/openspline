"""Garment-only segmentation and body landmarks for a previously fitted look."""
from io import BytesIO
from engine import decode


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
