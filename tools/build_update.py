"""Build an unsigned, reproducible update directory from the current sources.

python tools/build_update.py --apk-url https://host/path/HydroVocab.apk
Use a new --out directory for each release. Sign it with sign_update.py.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
DEFAULT = ROOT / "dist" / "updates"
LIMITS = {"version.json": 65536, "vocabulary.json": 12 << 20, "web-update.zip": 32 << 20}
FIELDS = {"format", "appId", "apkVersion", "minApkVersion", "webVersion", "vocabVersion",
          "vocabSha256", "webSha256", "apkUrls"}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def version(value):
    require(isinstance(value, str) and re.fullmatch(r"[0-9]{1,12}(\.[0-9]{1,12}){0,3}", value),
            "Expected one to four numeric version components")
    parts = tuple(map(int, value.split(".")))
    return parts + (0,) * (4 - len(parts))


def validate_manifest(m):
    require(isinstance(m, dict) and set(m) == FIELDS, "Unexpected manifest fields")
    require(type(m["format"]) is int and m["format"] == 1 and m["appId"] == "com.hydrovocab.app",
            "Wrong app or manifest format")
    require(version(m["apkVersion"]) >= version(m["minApkVersion"]), "APK too old for release")
    version(m["webVersion"])
    version(m["vocabVersion"])
    require(isinstance(m["apkUrls"], list) and m["apkUrls"], "A real HTTPS APK URL is required")
    for value in m["apkUrls"]:
        require(isinstance(value, str) and value.startswith("https://") and
                not re.search(r"[\s\\?#\x00-\x1f]", value), "Invalid APK URL")
        url = urlsplit(value)
        require(url.hostname and url.username is None and url.password is None and
                (url.port is None or url.port > 0), "Invalid APK host or credentials")


def read_file(path, limit):
    require(not path.is_symlink() and path.is_file() and 0 < path.stat().st_size <= limit,
            "Missing, linked, empty or oversized file: " + path.name)
    return path.read_bytes()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def check_package(folder):
    """Bind the exact manifest bytes to both payloads before signing or publishing."""
    allowed = set(LIMITS) | {"version.sig"}
    require(all(f.name in allowed for f in folder.iterdir()), "Unexpected files in update directory")
    raw = read_file(folder / "version.json", LIMITS["version.json"])
    m = json.loads(raw.decode("utf8"))
    validate_manifest(m)
    require(raw == manifest_bytes(m), "Manifest changed; rebuild with build_update.py")
    for filename, field in (("vocabulary.json", "vocabSha256"), ("web-update.zip", "webSha256")):
        require(digest(read_file(folder / filename, LIMITS[filename])) == m[field],
                "Digest mismatch: " + filename)
    with zipfile.ZipFile(folder / "web-update.zip") as archive:
        require(archive.namelist() == ["index.html"], "Only index.html is allowed")
        entry = archive.getinfo("index.html")
        require(entry.file_size <= LIMITS["web-update.zip"], "Expanded file too large")
        prefix = archive.read(entry)[:512]
        require(b"<head>" in prefix and b"<!-- HydroVocab managed Android entry -->" in prefix,
                "Invalid Android entry")
    return raw


def manifest_bytes(m):
    return (json.dumps(m, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf8")


def build(out, urls, minimum):
    require(not os.path.lexists(out), "Output already exists; select a new --out directory")
    template = json.loads((ROOT / "updates/version.json").read_text("utf8"))
    config = (ROOT / "assets/js/config.js").read_text("utf8")
    m = {"format": 1, "appId": "com.hydrovocab.app",
         "apkVersion": json.loads((ROOT / "package.json").read_text("utf8"))["version"],
         "minApkVersion": minimum or template["minApkVersion"],
         "apkUrls": urls or template["apkUrls"]}
    for key in ("webVersion", "vocabVersion"):
        values = re.findall(r"^\s*" + key + r":\s*'([^']+)'", config, re.M)
        require(len(values) == 1, "Missing or ambiguous config.js " + key)
        m[key] = values[0]
    validate_manifest(dict(m, vocabSha256="", webSha256=""))
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        work = Path(tmp)
        # Never collect the whole repository or copy signing material.
        for name in ("index.html", "sw.js", "manifest.webmanifest", "capacitor.config.json",
                     "data/vocabulary.json", "tools/build_android.py", "tools/build_all.py",
                     "tools/build_bundle.py", "tools/build_single.py", "assets/css/app.css",
                     "assets/icons/favicon.svg", "assets/icons/apple-touch-icon.png",
                     "assets/icons/icon-192.png", "assets/icons/icon-512.png",
                     "assets/icons/icon-maskable-512.png"):
            (work / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, work / name)
        (work / "assets/js").mkdir()
        for src in (ROOT / "assets/js").glob("*.js"):
            if src.name != "app.bundle.js" and not src.is_symlink():
                shutil.copyfile(src, work / "assets/js" / src.name)
        subprocess.run([sys.executable, "-X", "utf8", "tools/build_android.py"], cwd=work, check=True)
        stage = work / "publish"
        stage.mkdir()
        vocab = (work / "data/vocabulary.json").read_text("utf8").encode("utf8")
        (stage / "vocabulary.json").write_bytes(vocab)
        html = (work / "www/index.html").read_bytes()
        # Fixed timestamp and stored bytes avoid host-specific zlib output.
        entry = zipfile.ZipInfo("index.html", (1980, 1, 1, 0, 0, 0))
        entry.create_system = 3
        entry.external_attr = 0o100644 << 16
        with zipfile.ZipFile(stage / "web-update.zip", "w") as archive:
            archive.writestr(entry, html)
        m.update(vocabSha256=digest(vocab), webSha256=digest((stage / "web-update.zip").read_bytes()))
        (stage / "version.json").write_bytes(manifest_bytes(m))
        check_package(stage)
        stage.rename(out)
    print("Unsigned release:", out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=DEFAULT)
    parser.add_argument("--apk-url", action="append", help="Repeat for additional trusted mirrors")
    parser.add_argument("--min-apk-version")
    args = parser.parse_args()
    try:
        build(args.out.absolute(), args.apk_url, args.min_apk_version)
    except (ValueError, OSError, KeyError, zipfile.BadZipFile) as exc:
        parser.exit(1, "Build failed: " + str(exc) + "\n")
