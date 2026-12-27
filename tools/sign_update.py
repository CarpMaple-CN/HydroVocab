"""Generate, sign and verify HydroVocab release metadata with Python 3.10+ and Node 24.

keygen --dir <new directory outside this project>
sign --dir <release> --public <pinned DER> [--private <encrypted PEM>]
verify --dir <release> --public <pinned DER>

CI: UPDATE_SIGNING_PRIVATE_KEY is the full encrypted PEM, including line breaks.
UPDATE_SIGNING_PASSWORD holds its passphrase. Do not put either value in argv.
"""
import argparse
import base64
import getpass
import json
import os
import subprocess
import sys
from pathlib import Path

from build_update import DEFAULT, ROOT, check_package, digest, read_file, require

# Use the same RSA-PSS parameters as Web Crypto and LiveUpdatePlugin.
NODE = r"""
const crypto = require('node:crypto');
const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const pss = {padding:crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength:32};
const der = key => key.export({type:'spki',format:'der'}).toString('base64');
if (input.op === 'keygen') {
  const pair=crypto.generateKeyPairSync('rsa',{modulusLength:3072,publicExponent:65537});
  const pem=pair.privateKey.export({type:'pkcs8',format:'pem',cipher:'aes-256-cbc',
    passphrase:input.password});
  process.stdout.write(JSON.stringify({pem,public:der(pair.publicKey)}));
} else {
  const pub=crypto.createPublicKey({key:Buffer.from(input.public,'base64'),type:'spki',format:'der'});
  if (der(pub)!==input.public || pub.asymmetricKeyType!=='rsa' ||
      pub.asymmetricKeyDetails.modulusLength<3072) throw Error('Invalid pinned key');
  const data=Buffer.from(input.data,'base64');
  let signature;
  if(input.op==='sign'){
    const key=crypto.createPrivateKey({key:input.pem,format:'pem',passphrase:input.password});
    if(der(crypto.createPublicKey(key))!==input.public) throw Error('Wrong private key');
    signature=crypto.sign('sha256',data,{...pss,key});
  } else {
    signature=Buffer.from(input.signature,'base64');
  }
  if(!crypto.verify('sha256',data,{...pss,key:pub},signature)) throw Error('Signature mismatch');
  process.stdout.write(JSON.stringify({signature:signature.toString('base64')}));
}
"""


def crypto_call(**options):
    env = {k: v for k, v in os.environ.items()
           if k not in ("UPDATE_SIGNING_PRIVATE_KEY", "UPDATE_SIGNING_PASSWORD", "NODE_OPTIONS")}
    result = subprocess.run(["node", "--input-type=commonjs", "-e", NODE],
                            input=json.dumps(options).encode("utf8"), capture_output=True,
                            env=env, timeout=90)
    require(result.returncode == 0, "Crypto operation failed; check keys, passphrase or signature")
    return json.loads(result.stdout)


def password(new=False):
    value = os.environ.get("UPDATE_SIGNING_PASSWORD")
    if value is None:
        require(sys.stdin.isatty(), "Missing UPDATE_SIGNING_PASSWORD")
        value = getpass.getpass("Signing key passphrase: ")
        if new:
            require(value == getpass.getpass("Repeat passphrase: "), "Passphrases differ")
    require(len(value) >= 16, "Use a passphrase of at least 16 characters")
    return value


def outside(path):
    require(not path.resolve().is_relative_to(ROOT), "Keep private keys outside the project")


def keygen(folder):
    outside(folder)
    require(not os.path.lexists(folder), "Key directory already exists; refusing replacement")
    keys = crypto_call(op="keygen", password=password(True))
    public = base64.b64decode(keys["public"], validate=True)
    folder.mkdir(mode=0o700)
    pem = folder / "update-private.pem"
    with os.fdopen(os.open(pem, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as stream:
        stream.write(keys["pem"].encode("ascii"))
    (folder / "update-public.der").write_bytes(public)
    (folder / "update-public.base64").write_bytes(keys["public"].encode("ascii"))
    print("Key directory:", folder)
    print("Back up the encrypted PEM separately. Public key SHA-256:", digest(public))


def encode(data):
    return base64.b64encode(data).decode("ascii")


def process(args):
    folder = args.dir.absolute()
    if args.command == "keygen":
        keygen(folder)
        return
    raw = check_package(folder)
    public = read_file(args.public, 8192)
    common = {"data": encode(raw), "public": encode(public)}
    signature = folder / "version.sig"
    if args.command == "sign":
        require(not os.path.lexists(signature), "Already signed; verify or build in a new directory")
        if args.private:
            outside(args.private)
            pem = read_file(args.private, 32768).decode("ascii")
        else:
            pem = os.environ.get("UPDATE_SIGNING_PRIVATE_KEY", "")
        require(pem.startswith("-----BEGIN ENCRYPTED PRIVATE KEY-----"), "Encrypted PKCS8 PEM required")
        result = crypto_call(op="sign", pem=pem, password=password(), **common)
        require(check_package(folder) == raw, "Release changed while signing")
        with signature.open("xb") as stream:
            stream.write(result["signature"].encode("ascii"))
    text = read_file(signature, 2048).decode("ascii").strip()
    base64.b64decode(text, validate=True)
    crypto_call(op="verify", signature=text, **common)
    print("Verified manifest and both payloads. Public key SHA-256:", digest(public))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("keygen").add_argument("--dir", type=Path, required=True)
    for command in ("sign", "verify"):
        sub = commands.add_parser(command)
        sub.add_argument("--dir", type=Path, default=DEFAULT)
        sub.add_argument("--public", type=Path, required=True)
        if command == "sign":
            sub.add_argument("--private", type=Path)
    try:
        process(parser.parse_args())
    except (ValueError, OSError, KeyError, subprocess.TimeoutExpired) as exc:
        parser.exit(1, "Release operation failed: " + str(exc) + "\n")
