"""Build the browser, offline, Capacitor and portable releases from one source."""
import hashlib
import json
import re
import tempfile
import zipfile
from pathlib import Path

import build_android
import build_bundle
import build_single

ROOT = build_single.ROOT
# Explicit runtime allowlist: no recursive collection of project or signing files.
WEB_FILES = (
    "index.html", "manifest.webmanifest", "assets/css/app.css",
    "assets/js/app.bundle.js", "data/vocabulary-data.js", "data/vocabulary.json",
    "assets/icons/favicon.svg", "assets/icons/apple-touch-icon.png",
    "assets/icons/icon-192.png", "assets/icons/icon-512.png",
    "assets/icons/icon-maskable-512.png",
)
PORTABLE = WEB_FILES + (
    "sw.js", "HydroVocab-offline.html", "open-offline.bat",
    "start-lan.bat", "start-lan.ps1", "CHANGELOG.md",
)


def checked(name):
    path = ROOT
    for part in Path(name).parts:
        path = build_android.regular(path / part)
    if not path.is_file():
        raise ValueError(name)
    return path


def vocabulary():
    data = json.loads(checked("data/vocabulary.json").read_text("utf8"))
    items = data["items"]
    ids = {i["id"] for i in items}
    required = {f"hv-{n:03}" for n in range(1, 175)}
    if len(ids) != len(items) or not required <= ids:
        raise ValueError("Duplicate IDs or missing original vocabulary")
    if data["meta"]["total"] != len(items):
        raise ValueError("Update meta.total to match the vocabulary")
    for item in items:
        if not re.fullmatch(r"hv-[0-9]{3,}", item["id"]) or not item["en"] or not item["zh"]:
            raise ValueError(item["id"])
        for key in ("professionalExamples", "collocations", "confusables"):
            if not isinstance(item.get(key, []), list):
                raise ValueError(key)
        if not set(item.get("confusables", [])) <= ids:
            raise ValueError("Unknown confusable in " + item["id"])
    return data


def build_web():
    data = vocabulary()
    mirror = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    (ROOT / "data/vocabulary-data.js").write_text("window.HYDROVOCAB_DATA = " + mirror + ";\n", "utf8")
    build_bundle.main()
    build_single.main()
    worker = checked("sw.js")
    code = worker.read_text("utf8")
    shell = re.findall(r"'\./([^']+)'", code.split("];")[0])
    if set(shell) != set(WEB_FILES):
        raise ValueError("PWA and portable web file lists disagree")
    digest = hashlib.sha256()
    for name in shell:
        digest.update(checked(name).read_bytes())
    version = "hydrovocab-v1.1.0-" + digest.hexdigest()[:12]
    result, count = re.subn(r"const CACHE_VERSION = '[^']+';", f"const CACHE_VERSION = '{version}';", code)
    if count != 1:
        raise ValueError("Missing or ambiguous PWA cache key")
    worker.write_text(result, "utf8")


def portable():
    target = ROOT / "HydroVocab-portable.zip"
    with tempfile.TemporaryDirectory(dir=ROOT) as staging:
        output = Path(staging) / target.name
        with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for name in PORTABLE:
                archive.write(checked(name), "HydroVocab/" + name)
        with zipfile.ZipFile(output) as archive:
            if archive.testzip() or archive.namelist() != ["HydroVocab/" + f for f in PORTABLE]:
                raise ValueError("Portable ZIP validation failed")
        output.replace(target)
    print(f"Portable ZIP ready: {len(PORTABLE)} files")


def main():
    build_android.check_destination()
    build_web()
    build_android.publish()
    portable()


if __name__ == "__main__":
    main()
