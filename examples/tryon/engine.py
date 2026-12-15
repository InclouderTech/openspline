"""GPU fitting engine. Only the bundled demonstration images can be written to disk."""
from io import BytesIO
from pathlib import Path
import time

from PIL import Image, ImageOps, UnidentifiedImageError

APP = Path(__file__).resolve().parent
HOME = APP.parent
SAMPLES = {"dress": "one-pieces", "rose": "one-pieces", "indigo": "one-pieces",
           "top": "tops", "pants": "bottoms", "kurta": "one-pieces", "polo": "tops"}
MENS = {"polo", "kurta"}
ASSETS = APP / "assets"
LOOKS = HOME / "looks"
RETAIL = HOME / "retail" / "9972767.jpg"
if RETAIL.is_file():
    SAMPLES["roadster"] = "tops"
    MENS.add("roadster")
Image.MAX_IMAGE_PIXELS = 24_000_000


def reference(key):
    if key == "roadster":
        return RETAIL, "model"
    return ASSETS / (key + ".png"), "flat-lay"


def decode(source):
    try:
        with Image.open(source, formats=["PNG", "JPEG", "WEBP"]) as raw:
            if getattr(raw, "is_animated", False) or min(raw.size) < 200 or raw.width*raw.height > 24_000_000:
                raise ValueError
            im = ImageOps.exif_transpose(raw)
            im.thumbnail((1728, 1728), Image.Resampling.LANCZOS)
            if "A" in im.getbands() or "transparency" in im.info:
                rgba = im.convert("RGBA")
                im = Image.new("RGB",rgba.size,"white")
                im.paste(rgba,mask=rgba.getchannel("A"))
            return im.convert("RGB")
    except (Image.DecompressionBombError, UnidentifiedImageError, ValueError, OSError, SyntaxError) as exc:
        raise ValueError("Use a still JPG, PNG or WebP between 200 pixels and 24 megapixels.") from exc


def jpeg(img):
    data = BytesIO()
    img.save(data, "JPEG", quality=95, subsampling=0, optimize=True)
    return data.getvalue()


class Fitting:
    def __init__(self):
        import torch
        from fashn_vton import TryOnPipeline
        if not torch.cuda.is_available():
            raise RuntimeError("GPU unavailable")
        torch.set_num_threads(2)
        torch.cuda.set_per_process_memory_fraction(.24)
        self.pipeline = TryOnPipeline(weights_dir=str(HOME/"weights"),device="cuda")

    def render(self, person, garment, category, source, seed, *, photo=False, short=False):
        import torch
        started = time.monotonic()
        try:
            result = self.pipeline(person_image=person, garment_image=garment,
                                   category=category, garment_photo_type=source,
                                   num_samples=1, seed=seed, num_timesteps=30)
            image = result.images[0]
            if photo:
                from photo_fit import finish_photo
                image = finish_photo(self.pipeline.hp_model, person, image, category, short)
            data = jpeg(image)
            print("Render complete", category, round(time.monotonic()-started,2), "s",
                  round(torch.cuda.max_memory_reserved()/2**30,2),"GiB torch peak", flush=True)
            return data
        finally:
            torch.cuda.empty_cache()

    def prepare(self):
        LOOKS.mkdir(mode=0o700,exist_ok=True)
        for asset in ("person", "man", *SAMPLES):
            if asset == "roadster":
                continue  # Keep the retailer's model photo outside the public gallery.
            picture = decode(ASSETS/(asset+".png"))
            (LOOKS/(asset+".jpg")).write_bytes(jpeg(picture))
        for asset, category in SAMPLES.items():
            out = LOOKS/(asset+"-result.jpg")
            if not out.exists():
                seed = 17 if asset in {"dress","kurta"} else 42
                subject = "man.png" if asset in MENS else "person.png"
                garment, kind = reference(asset)
                result = self.render(decode(ASSETS/subject),decode(garment),category,kind,seed)
                out.with_suffix(".part").write_bytes(result)
                out.with_suffix(".part").replace(out)


if __name__ == "__main__":
    Fitting().prepare()
