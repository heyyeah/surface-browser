"""Collect real web photos for the depth spike through the local dev server's extractor.

Usage: python fetch_images.py <out_dir> [server]   (server defaults to http://127.0.0.1:8788)
"""

import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path

PAGES = [
    "https://en.wikipedia.org/wiki/Venice",
    "https://en.wikipedia.org/wiki/Coral_reef",
    "https://en.wikipedia.org/wiki/Mount_Everest",
    "https://en.wikipedia.org/wiki/Cat",
    "https://en.wikipedia.org/wiki/Tokyo",
    "https://en.wikipedia.org/wiki/Forest",
    "https://en.wikipedia.org/wiki/Interior_design",
    "https://en.wikipedia.org/wiki/Street_food",
]
PER_PAGE = 3
MIN_SIDE = 220
UA = {"User-Agent": "depth-spike/0.1"}


def get(url: str) -> bytes:
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as r:
        return r.read()


def main() -> None:
    out = Path(sys.argv[1])
    server = sys.argv[2] if len(sys.argv) > 2 else "http://127.0.0.1:8788"
    out.mkdir(parents=True, exist_ok=True)
    for page in PAGES:
        items = json.loads(get(f"{server}/api/extract?url={urllib.parse.quote(page, safe='')}"))["items"]
        photos = [
            i for i in items
            if i["imageUrl"].lower().split("?")[0].endswith((".jpg", ".jpeg"))
            and min(i.get("width") or 0, i.get("height") or 0) >= MIN_SIDE
        ][:PER_PAGE]
        slug = page.rstrip("/").rsplit("/", 1)[-1].lower()
        for n, item in enumerate(photos):
            path = out / f"{slug}-{n}.jpg"
            if not path.exists():
                path.write_bytes(get(item["imageUrl"]))
            print(path.name, item.get("width"), item.get("height"))


if __name__ == "__main__":
    main()
