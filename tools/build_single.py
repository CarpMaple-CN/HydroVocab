# -*- coding: utf-8 -*-
"""Create HydroVocab-offline.html: a fully self-contained single file.

No network, Node, Python, or server is needed to use the result.  Progress is
still stored by the browser in localStorage.
"""
from __future__ import annotations

import base64
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INDEX = ROOT / "index.html"
CSS = ROOT / "assets" / "css" / "app.css"
JS = ROOT / "assets" / "js" / "app.bundle.js"
DATA = ROOT / "data" / "vocabulary.json"
FAVICON = ROOT / "assets" / "icons" / "favicon.svg"
APPLE_ICON = ROOT / "assets" / "icons" / "apple-touch-icon.png"
OUT = ROOT / "HydroVocab-offline.html"


def data_uri(path: Path, mime: str) -> str:
    encoded = base64.b64encode(path.read_bytes()).decode("ascii")
    return f"data:{mime};base64,{encoded}"


def main() -> None:
    html = INDEX.read_text(encoding="utf-8")
    css = CSS.read_text(encoding="utf-8")
    js = JS.read_text(encoding="utf-8")
    data_text = DATA.read_text(encoding="utf-8")
    if "</script" in data_text.lower() or "</script" in js.lower():
        raise SystemExit("Inline content contains a closing script tag; aborting.")

    html = re.sub(r'\n\s*<link rel="manifest"[^>]*>', "", html)
    html = re.sub(
        r'\n\s*<link rel="icon"[^>]*>',
        f'\n  <link rel="icon" href="{data_uri(FAVICON, "image/svg+xml")}">',
        html,
    )
    html = re.sub(
        r'\n\s*<link rel="apple-touch-icon"[^>]*>',
        f'\n  <link rel="apple-touch-icon" href="{data_uri(APPLE_ICON, "image/png")}">',
        html,
    )
    html = html.replace(
        '  <link rel="stylesheet" href="./assets/css/app.css">',
        f"  <style>\n{css}\n  </style>",
    )
    # Data is inlined in the head; the app script must run after the body exists.
    html = html.replace(
        '  <script src="./data/vocabulary-data.js" defer></script>\n'
        '  <script src="./assets/js/app.bundle.js" defer></script>',
        "  <script>\n"
        "window.__HYDROVOCAB_SINGLE_FILE__ = true;\n"
        f"window.HYDROVOCAB_DATA = {data_text.strip()};\n"
        "  </script>",
    )
    if "</script>" not in html or "window.HYDROVOCAB_DATA" not in html:
        raise SystemExit("Failed to inline the data script.")
    html = html.replace(
        "</body>",
        "  <script>\n"
        f"{js}\n"
        "  </script>\n"
        "</body>",
    )
    html = html.replace(
        "<title>HydroVocab",
        "<!-- 离线单文件版 · 直接双击或用手机浏览器打开即可使用 -->\n  <title>HydroVocab",
        1,
    )
    OUT.write_text(html, encoding="utf-8")
    size_kb = OUT.stat().st_size / 1024
    print(f"wrote {OUT} ({size_kb:.1f} KB)")
    print(f"items: {len(json.loads(data_text)['items'])}")


if __name__ == "__main__":
    main()
