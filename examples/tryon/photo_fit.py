"""Finish a still using the original portrait and the fitted garment."""
import numpy as np
from PIL import Image, ImageFilter


def photo_mask(before, after, category, labels, short=False):
    """Work at the render resolution. White pixels come from the GPU fit."""
    if before.ndim != 2 or before.shape != after.shape:
        raise ValueError("Image and segmentation sizes do not match")
    height, width = before.shape

    def has(parsing, *parts):
        return np.isin(parsing, [labels[p] for p in parts])

    def expand(mask, radius):
        surface = Image.fromarray(mask.astype("uint8"))
        return np.asarray(surface.filter(ImageFilter.MaxFilter(2 * radius + 1))) != 0

    tops = ("top", "dress", "scarf")
    bottoms = ("pants", "skirt", "belt")
    parts = {"tops": tops, "bottoms": bottoms, "one-pieces": tops + bottoms}[category]
    source = has(before, *parts)
    result = has(after, *parts)
    if result.mean() < .008:
        raise ValueError("The selected garment is outside the photo")
    seam = max(2, round(min(width, height) * .005))
    # Always erase the old garment, including a taller collar, longer cuffs
    # or hem. Preserve the fitted image's newly exposed skin in these areas.
    selected = source | result
    if category == "tops" and source.any():
        counts = source.sum(axis=1)
        rows = np.flatnonzero(counts > counts.max() * .06)
        first, last = rows[[0, -1]]
        collar = first + round(.25 * (last - first))
        # The model sometimes hallucinates a bag, belt or a long black
        # streak between an arm and the waist. Below the shoulder line
        # follow the original background and preserve the trousers.
        allowed = ~has(before, "background", *bottoms)
        if short:
            allowed &= expand(source, seam * 4)
        else:
            # A long sleeve can fill the gap beside a short sleeve in a
            # portrait. Preserve its drape where the arms leave the frame.
            allowed |= has(before, "background") & expand(has(before, "arms"), seam * 4)
            if last > height * .90:
                allowed |= has(before, "background")
        allowed[:collar] = True
        selected = source | (result & allowed)
        # A new cuff can expose a slightly wider arm. Keep skin close to
        # the upper sleeve where the old silhouette would leave a notch.
        skin = has(after, "arms") & has(before, "background")
        skin[last + 1:] = False
        selected |= skin & expand(source, seam * 3)

    # In a dress fit the skirt can be wider than the original silhouette.
    # Protect the person's face, hair, hands and shoes in every category.
    protect = has(before, "face", "hair", "hands", "glasses", "hat", "feet")
    if category == "bottoms":
        protect |= has(before, "arms")
    # A small soft seam covers antialiasing on the old garment. Its interior
    # remains fully opaque so the two collars do not show through each other.
    edge = expand(selected, max(1, seam // 2)) & ~protect
    mask = Image.fromarray(edge.astype("uint8") * 255)
    soft = np.array(mask.filter(ImageFilter.GaussianBlur(max(.85, seam * .50))))
    # The old neckline can be visible as a change in skin tone. Blend
    # along the neck and arms only where both photos agree on exposed skin.
    # Leave the garment boundary crisp and keep the original face.
    for label, spread in (("torso", .038), ("arms", .021)):
        common = (before == labels[label]) & (after == labels[label])
        if common.any():
            nearby = mask.filter(ImageFilter.GaussianBlur(max(3, width * spread)))
            ramp = np.clip(np.asarray(nearby, dtype=np.float32) * 2.3 - 10, 0, 255)
            soft[common] = np.maximum(soft[common], ramp[common])
    soft[source & ~protect] = 255
    soft[protect] = 0
    return Image.fromarray(soft)


def finish_photo(parser, person, generated, category, short=False):
    """Keep source resolution for original detail when it exceeds model output."""
    from fashn_human_parser import LABELS_TO_IDS
    resize = Image.Resampling.LANCZOS
    original = person.resize(generated.size, resize)
    before = parser.predict(np.asarray(original))
    after = parser.predict(np.asarray(generated))
    mask = photo_mask(before, after, category, LABELS_TO_IDS, short)
    if max(person.size) > max(generated.size):
        generated = generated.resize(person.size, resize)
        mask = mask.resize(person.size, Image.Resampling.BILINEAR)
        original = person
    return Image.composite(generated, original, mask)
