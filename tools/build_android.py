"""Build the offline Capacitor entry without copying the project tree."""
import json
import os
import stat
import tempfile
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WWW = ROOT / "www"
MARKER = "<!-- HydroVocab managed Android entry -->"


def regular(path):
    """Reject symlinks, Windows junctions and other reparse points."""
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError(f"Linked build path rejected: {path}")
    return path


class OfflineCheck(HTMLParser):
    def handle_starttag(self, tag, attrs):
        for key, value in attrs:
            if key in ("src", "href") and value and not value.startswith(("#", "data:")):
                raise ValueError(f"External dependency in Android entry: {tag} {value}")


def check_destination():
    config = json.loads((ROOT / "capacitor.config.json").read_text("utf8"))
    if config.get("webDir") != "www" or config.get("appId") != "com.hydrovocab.app":
        raise ValueError("Unexpected Capacitor project or webDir")
    if config.get("server", {}).get("url"):
        raise ValueError("Remote server.url would bypass the offline entry")
    if not os.path.lexists(WWW):
        return
    regular(WWW)
    for path in WWW.iterdir():
        if path.name != "index.html" or not regular(path).is_file():
            raise ValueError(f"Unexpected file in www; nothing removed: {path}")
        if MARKER not in path.read_text("utf8")[:200]:
            raise ValueError("Refusing to replace an unmanaged www/index.html")


def publish():
    check_destination()
    source = regular(ROOT / "HydroVocab-offline.html").read_text("utf8")
    if not all(s in source for s in ("<head>", "window.__HYDROVOCAB_SINGLE_FILE__ = true;",
                                     "window.HYDROVOCAB_DATA =", "const mod_app =")):
        raise ValueError("Incomplete offline application")
    parser = OfflineCheck()
    parser.feed(source)
    parser.close()
    # Keep the single-file flag so the APK never installs a second PWA cache.
    html = source.replace("<head>", "<head>\n" + MARKER, 1)
    WWW.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ROOT) as staging:
        entry = Path(staging) / "index.html"
        entry.write_text(html, encoding="utf8", newline="\n")
        check_destination()
        entry.replace(WWW / "index.html")
    print("Android web assets ready: www/index.html")


if __name__ == "__main__":
    from build_all import build_web
    check_destination()
    build_web()
    publish()
