"""Prepare disposable CI checkouts and sign the independent vocabulary catalog."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess

from build_books import EXAMS, INDEX, ROOT
from build_update import digest, read_file, require, version
from sign_update import crypto_call, encode, password

PUBLIC = ROOT / 'android/app/src/main/assets/update-public.der'


def embed():
    # Run before configure_updates so the Java baseline matches both web builds.
    path = ROOT / 'assets/js/config.js'
    source = path.read_text('utf8')
    index = json.loads(INDEX.read_bytes())
    require(index['defaultBookId'] == 'hydrovocab', 'Invalid default book')
    require({b['id'] for b in index['books'] if not b['builtin']} == set(EXAMS),
            'Unexpected exam catalog')
    start = source.index('const EMBEDDED_CATALOG = ') + len('const EMBEDDED_CATALOG = ')
    _, size = json.JSONDecoder().raw_decode(source[start:])
    require(source[start + size] == ';', 'Unexpected catalog declaration')
    source = source[:start] + json.dumps(index, ensure_ascii=False, indent=2) + source[start + size:]
    # Migrate the pre-center checkout only. Keep future explicit version bumps.
    source = source.replace("  webVersion: '1.1.0',", "  webVersion: '2.2.0',")
    path.write_text(source, encoding='utf8', newline='\n')
    subprocess.run(['node', '--input-type=module', '-e', """
      import {EMBEDDED_CATALOG as catalog} from './assets/js/config.js';
      import {validateCatalog} from './assets/js/vocabManager.js';
      validateCatalog(catalog);
    """], cwd=ROOT, check=True)


def signature(folder, public, sign=False):
    raw = read_file(folder / 'catalog.json', 262144)
    args = dict(data=encode(raw), public=encode(read_file(public, 8192)))
    sig = folder / 'catalog.sig'
    if sign:
        pem = os.environ.get('UPDATE_SIGNING_PRIVATE_KEY', '')
        require(pem.startswith('-----BEGIN ENCRYPTED PRIVATE KEY-----'), 'Encrypted PEM required')
        result = crypto_call(op='sign', pem=pem, password=password(), **args)
        with sig.open('xb') as stream:
            stream.write(result['signature'].encode('ascii'))
    crypto_call(op='verify', signature=read_file(sig, 2048).decode('ascii').strip(), **args)
    return json.loads(raw)


def guard(old, new):
    delta = version(new['catalogVersion']) >= version(old['catalogVersion'])
    require(delta, 'Catalog downgrade')
    if version(new['catalogVersion']) == version(old['catalogVersion']):
        require(new == old, 'Increase catalogVersion')
    books = {b['id']: b for b in new['books']}
    for before in old['books']:
        if before['builtin'] or before['status'] != 'available':
            continue
        after = books.get(before['id'])
        require(after and after['status'] == 'available', 'Published book missing')
        previous, current = version(before['version']), version(after['version'])
        require(current > previous or (current == previous and before['sha256'] == after['sha256']),
                'Increase book version: ' + before['id'])


def check(folder):
    catalog = json.loads(read_file(folder / 'catalog.json', 262144))
    require(catalog == json.loads(INDEX.read_bytes()), 'Unreviewed catalog')
    seen = set()
    for row in catalog['books']:
        if row['builtin']:
            continue
        bid = row['id']
        require(bid in EXAMS and bid not in seen and row['path'] == f'books/{bid}.json'
                and row['status'] == 'available', 'Unexpected book')
        seen.add(bid)
        raw = read_file(folder / row['path'], 12 * 1024 * 1024)
        require(len(raw) == row['bytes'] and digest(raw) == row['sha256'], 'Bad resource: ' + bid)
        payload = json.loads(raw)
        require(payload['schemaVersion'] == 1 and payload['id'] == bid and
                payload['version'] == row['version'] and len(payload['items']) == row['total'],
                'Invalid metadata: ' + bid)
    require(seen == set(EXAMS), 'Incomplete books')
    require({p.name for p in (folder / 'books').iterdir()} == {k + '.json' for k in seen},
            'Unexpected files in books')
    return catalog


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['embed', 'sign', 'verify'])
    parser.add_argument('--dir', type=Path, default=ROOT / 'dist/book-release')
    parser.add_argument('--public', type=Path, default=PUBLIC)
    parser.add_argument('--previous', type=Path)
    args = parser.parse_args()
    if args.command == 'embed':
        embed()
        return
    catalog = check(args.dir)
    if args.previous:
        guard(signature(args.previous, args.public), catalog)
    signature(args.dir, args.public, args.command == 'sign')
    print('Verified signed catalog', catalog['catalogVersion'], 'and', len(EXAMS), 'books')


if __name__ == '__main__':
    main()

