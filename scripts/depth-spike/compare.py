"""Run Depth Pro 2 S and Depth Anything V2 Small on a folder of images.

Writes <out>/<model>/<name>.png (8-bit inverse depth, white = near, scaled to the
2nd–98th percentile of each image) and <out>/manifest.json with timings for the viewer.
Run with the Python env that has depth_pro_2 and transformers installed:

    python compare.py <images_dir> <out_dir>
"""

import json
import sys
import time
from pathlib import Path

import numpy as np
import torch
from PIL import Image

MODELS = ["depthpro2-s", "depth-anything-v2-small"]


def to_png(inv: np.ndarray, path: Path) -> None:
    lo, hi = np.percentile(inv[np.isfinite(inv)], [2, 98])
    v = np.clip((inv - lo) / max(hi - lo, 1e-6), 0, 1)
    Image.fromarray((v * 255).astype(np.uint8)).save(path)


def sync() -> None:
    if torch.backends.mps.is_available():
        torch.mps.synchronize()


def depth_pro_2():
    from depth_pro_2 import create_model_and_transforms, load_rgb

    model, transform = create_model_and_transforms("depthpro2-s")

    def run(path: Path) -> np.ndarray:
        image, f_px = load_rgb(path)
        with torch.no_grad():
            out = model.infer(transform(image), f_px=f_px)
        return out["inverse_depth"].float().cpu().numpy().squeeze()

    return run


def depth_anything():
    from transformers import pipeline

    device = "mps" if torch.backends.mps.is_available() else "cpu"
    pipe = pipeline("depth-estimation", model="depth-anything/Depth-Anything-V2-Small-hf", device=device)

    def run(path: Path) -> np.ndarray:
        image = Image.open(path).convert("RGB")
        pred = pipe(image)["predicted_depth"]  # relative inverse depth at the model's size
        pred = torch.nn.functional.interpolate(
            pred[None, None] if pred.ndim == 2 else pred[None], size=image.size[::-1], mode="bicubic"
        )
        return pred.squeeze().float().cpu().numpy()

    return run


def main() -> None:
    src, out = Path(sys.argv[1]), Path(sys.argv[2])
    images = sorted(p for p in src.iterdir() if p.suffix.lower() in (".jpg", ".jpeg", ".png", ".webp"))
    manifest = {"images": [], "models": MODELS, "timings_ms": {}}
    for name, factory in zip(MODELS, [depth_pro_2, depth_anything]):
        (out / name).mkdir(parents=True, exist_ok=True)
        run = factory()
        run(images[0])  # warm-up, not timed
        times = []
        for p in images:
            sync()
            t = time.perf_counter()
            inv = run(p)
            sync()
            times.append((time.perf_counter() - t) * 1000)
            to_png(inv, out / name / f"{p.stem}.png")
        manifest["timings_ms"][name] = {"median": float(np.median(times)), "max": float(max(times))}
        print(name, manifest["timings_ms"][name])
    for p in images:
        w, h = Image.open(p).size
        manifest["images"].append({"name": p.stem, "file": f"input/{p.name}", "width": w, "height": h})
    (out / "manifest.json").write_text(json.dumps(manifest, indent=1))


if __name__ == "__main__":
    main()
