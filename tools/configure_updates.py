"""Configure disposable CI checkouts and guard signed release transitions."""
import base64
import json
import os
import re
import subprocess
import sys
from pathlib import Path

from build_update import ROOT, check_package, require, version

JAVA = ROOT / "android/app/src/main/java/com/hydrovocab/app/LiveUpdatePlugin.java"
KEY = ROOT / "android/app/src/main/assets/update-public.der"


def configure():
    repo = os.environ["GITHUB_REPOSITORY"]
    require(re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", repo), "Invalid repository")
    owner, name = repo.split("/")
    key = os.environ["UPDATE_PUBLIC_KEY"].strip()
    der = base64.b64decode(key, validate=True)
    require(base64.b64encode(der).decode() == key, "Noncanonical public key")
    subprocess.run(["node", "-e", """
      const c = require('node:crypto'), data = require('node:fs').readFileSync(0);
      const k = c.createPublicKey({key:data,format:'der',type:'spki'});
      if(k.asymmetricKeyType !== 'rsa' || k.asymmetricKeyDetails.modulusLength < 3072 ||
        !k.export({type:'spki',format:'der'}).equals(data)) process.exit(1);
    """], input=der, check=True)
    config = ROOT / "assets/js/config.js"
    source = config.read_text("utf8")
    web, = re.findall(r"^  webVersion: '([^']+)'", source, re.M)
    version(web)
    prefix, body = source.split("  updates: Object.freeze({")
    updates, suffix = body.split("  github: Object.freeze({")
    for field, value in dict(owner=owner, repository=name, ref="hv-updates", publicKey=key).items():
        updates, n = re.subn(rf"^    {field}: '[^']*'", f"    {field}: '{value}'", updates, flags=re.M)
        require(n == 1, "Missing update field: " + field)
    if os.environ.get("UPDATE_BASE_URL"):
        from urllib.parse import urlsplit
        url = os.environ["UPDATE_BASE_URL"].strip().rstrip("/")
        parsed = urlsplit(url)
        require(re.fullmatch(r"https://[a-zA-Z0-9._:/~-]+", url) and parsed.hostname and
                parsed.username is None and parsed.port != 0, "Invalid mirror base")
        updates, n = re.subn(r"^    customBaseUrl: '[^']*'", f"    customBaseUrl: '{url}'", updates, flags=re.M)
        require(n == 1, "Missing customBaseUrl")
    java, n = re.subn(r'BUILTIN = "[0-9.]+";', f'BUILTIN = "{web}";', JAVA.read_text("utf8"))
    require(n == 1, "Missing APK baseline")
    KEY.parent.mkdir(parents=True, exist_ok=True)
    KEY.write_bytes(der)
    JAVA.write_text(java, encoding="utf8")
    config.write_text(prefix + "  updates: Object.freeze({" + updates +
                      "  github: Object.freeze({" + suffix, encoding="utf8")


def guard(old, new):
    previous, current = [json.loads(check_package(folder)) for folder in (old, new)]
    for field in ("webVersion", "vocabVersion", "apkVersion", "minApkVersion"):
        require(version(current[field]) >= version(previous[field]), "Downgrade: " + field)
    if version(current["vocabVersion"]) == version(previous["vocabVersion"]):
        require(current["vocabSha256"] == previous["vocabSha256"], "Increase vocabVersion")
        # The offline HTML also embeds vocabulary, so a vocabulary bump changes both hashes.
        if version(current["webVersion"]) == version(previous["webVersion"]):
            require(current["webSha256"] == previous["webSha256"], "Increase webVersion")
    old_items, new_items = [
        {row["id"]: (row["en"], row["kind"]) for row in
         json.loads((folder / "vocabulary.json").read_bytes())["items"]}
        for folder in (old, new)]
    require(old_items.items() <= new_items.items(), "Do not remove or repurpose a vocabulary ID")


if __name__ == "__main__":
    if sys.argv[1:] == ["configure"]:
        configure()
    elif len(sys.argv) == 4 and sys.argv[1] == "guard":
        guard(Path(sys.argv[2]), Path(sys.argv[3]))
    else:
        sys.exit("Expected configure or guard OLD NEW")
