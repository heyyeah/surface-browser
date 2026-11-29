"""Depth map sidecar for the depth-in-sphere spike (dev only).

POST /depth with image bytes, get back an 8-bit grayscale PNG: Depth Anything V2
Small's relative inverse depth, white = near, scaled to the 2nd-98th percentile
like compare.py, long edge --max-edge (the model predicts at ~518 px whatever
the input size, so small images still get a full-detail map). GET /health answers "ok".

Single-threaded on purpose: the model is not shared across threads, and the Node
server already queues. Binds to loopback only.

    python depth_server.py [--port 8790] [--max-edge 512]

Run it with a Python that has torch, transformers and pillow.
"""

import argparse
import io
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import numpy as np
import torch
from PIL import Image

MAX_BODY_BYTES = 8 * 1024 * 1024
MODEL = "depth-anything/Depth-Anything-V2-Small-hf"


def load_pipe():
    from transformers import pipeline

    device = "mps" if torch.backends.mps.is_available() else "cpu"
    pipe = pipeline("depth-estimation", model=MODEL, device=device)
    print(f"depth: {MODEL} on {device}", flush=True)
    return pipe


def depth_png(pipe, data: bytes, max_edge: int) -> bytes:
    image = Image.open(io.BytesIO(data))
    image.load()
    image = image.convert("RGB")
    w, h = image.size
    scale = max_edge / max(w, h)
    out_size = (max(1, round(h * scale)), max(1, round(w * scale)))
    with torch.no_grad():
        pred = pipe(image)["predicted_depth"]
        pred = pred[None, None] if pred.ndim == 2 else pred[None]
        pred = torch.nn.functional.interpolate(pred, size=out_size, mode="bicubic")
    inv = pred.squeeze().float().cpu().numpy()
    finite = inv[np.isfinite(inv)]
    lo, hi = np.percentile(finite, [2, 98]) if finite.size else (0.0, 1.0)
    v = np.clip((inv - lo) / max(hi - lo, 1e-6), 0, 1)
    buf = io.BytesIO()
    Image.fromarray((v * 255).astype(np.uint8)).save(buf, format="PNG")
    return buf.getvalue()


def make_handler(pipe, max_edge: int):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/health":
                self.reply(200, b"ok", "text/plain")
            else:
                self.reply(404, b"not found", "text/plain")

        def do_POST(self):
            if self.path.split("?")[0] != "/depth":
                self.reply(404, b"not found", "text/plain")
                return
            length = int(self.headers.get("content-length") or 0)
            if length <= 0 or length > MAX_BODY_BYTES:
                self.reply(413, b"bad length", "text/plain")
                return
            data = self.rfile.read(length)
            started = time.perf_counter()
            try:
                png = depth_png(pipe, data, max_edge)
            except Exception as err:  # unreadable image, model error
                self.reply(422, str(err).encode()[:200], "text/plain")
                return
            ms = (time.perf_counter() - started) * 1000
            print(f"depth: {len(data)} B -> {len(png)} B png in {ms:.0f} ms", flush=True)
            self.reply(200, png, "image/png")

        def reply(self, status, body, content_type):
            self.send_response(status)
            self.send_header("content-type", content_type)
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8790)
    parser.add_argument("--max-edge", type=int, default=512)
    args = parser.parse_args()
    pipe = load_pipe()
    server = HTTPServer(("127.0.0.1", args.port), make_handler(pipe, args.max_edge))
    print(f"depth: listening on http://127.0.0.1:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()
