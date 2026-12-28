"""Build six on-demand dictionaries without changing the APK or signing keys.
Run python tools/build_books.py --out ../book-release
Optional --source DIR reads the pinned ecdict.csv and LICENSE from a local cache.
The resulting catalog.json must be signed before publication.
"""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import re
import tempfile
import unicodedata
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
INDEX = ROOT / 'data/catalog.json'
REPO = 'https://github.com/skywind3000/ECDICT'
BASE = 'https://raw.githubusercontent.com/skywind3000/ECDICT/master/'
FILES = {
    'LICENSE': 'f8552dd246f61a4e064569eae6194a01c6b3d63b03bf27c6ca863593c549ed0f',
    'ecdict.csv': 'd1ecbdf9ee2b920afb6f430ca6b6bb9f559588cf0dff86e04bd255f9390843cc',
}
EXAMS = {'kaoyan-1': 'ky', 'kaoyan-2': 'ky', 'cet4': 'cet4',
         'cet6': 'cet6', 'ielts': 'ielts', 'toefl': 'toefl'}
FREQUENCY = '通用语料前3000名，优先 frq，缺失时采用 bnc，非真题频次'


def verify(folder, download):
    for name, expected in FILES.items():
        path = folder / name
        if download:
            with urlopen(BASE + name, timeout=120) as src, path.open('xb') as dst:
                while chunk := src.read(1024 * 1024):
                    dst.write(chunk)
        digest = hashlib.sha256()
        with path.open('rb') as src:
            while chunk := src.read(1024 * 1024):
                digest.update(chunk)
        if digest.hexdigest() != expected:
            raise ValueError(f'{name}: incomplete or changed source, review before updating')


def clean(text):
    return ' '.join(unicodedata.normalize('NFC', text).split())


def collect(path):
    groups = {tag: {} for tag in EXAMS.values()}
    with path.open(encoding='utf-8-sig', newline='') as src:
        for raw in csv.DictReader(src, strict=True):
            tags = groups.keys() & set(raw['tag'].split())
            if not tags:
                continue
            en = clean(raw['word'])
            key = en.lower().replace('’', "'").replace('‘', "'")
            zh = clean(raw['translation'].replace(r'\n', '；'))
            if not key or not zh or len(zh) > 4096 or len(en) > 256:
                raise ValueError(f'Invalid entry: {en}')
            rank = int(raw['frq'] or 0) or int(raw['bnc'] or 0)
            pos = re.match(r'^[a-z]{1,6}\.', zh)
            row = dict(en=en, wordKey=key, zh=zh, phonetic=clean(raw['phonetic']),
                       pos=pos[0] if pos else '', kind='phrase' if ' ' in en else 'word',
                       tags=['syllabus'])
            if 0 < rank <= 3000:
                row['tags'].append('high_frequency')
            for tag in tags:
                # Prefer lowercase spellings for case-insensitive duplicates.
                if key not in groups[tag] or en == key:
                    groups[tag][key] = row
    return groups


def build(source, out, refresh):
    catalog = json.loads(INDEX.read_text(encoding='utf8'))
    groups = collect(source / 'ecdict.csv')
    license_text = (source / 'LICENSE').read_text(encoding='utf8')
    catalog['catalogVersion'] = '1.1.0'
    catalog['source'] = dict(url=REPO, sha256=FILES['ecdict.csv'], frequency=FREQUENCY,
                             note='ECDICT 考试标签参考词表，考研英语一、二共用 ky 基础词表')
    resources = {}
    for book in catalog['books']:
        if book['builtin']:
            continue
        bid = book['id']
        tag = EXAMS[bid]
        if tag == 'ky':
            book['name'] = book['name'].split(' · ')[0] + ' · 共用基础词表'
        items = sorted(groups[tag].values(), key=lambda row: row['wordKey'])
        high = sum('high_frequency' in row['tags'] for row in items)
        if not 0 < high < len(items):
            raise ValueError(f'Invalid frequency range for {bid}')
        payload = dict(schemaVersion=1, id=bid, version='2', name=book['name'],
                       source=catalog['source'], license=license_text, items=items)
        data = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode()
        if len(data) > 12 * 1024 * 1024 or book['path'] != f'books/{bid}.json':
            raise ValueError(bid)
        book.update(version='2', total=len(items), highFrequencyCount=high,
                    sha256=hashlib.sha256(data).hexdigest(), bytes=len(data), status='available')
        resources[book['path']] = data
        print(bid, len(items), high, len(data))
    if len(resources) != len(EXAMS):
        raise ValueError('Unexpected catalog')
    index = (json.dumps(catalog, ensure_ascii=False, indent=2) + '\n').encode()
    if not refresh and json.loads(INDEX.read_bytes()) != catalog:
        raise ValueError('Generated metadata differs from the committed catalog')
    out.mkdir(parents=True, exist_ok=False)
    (out / 'books').mkdir()
    for name, data in resources.items():
        (out / name).write_bytes(data)
    (out / 'catalog.json').write_bytes(index)
    if refresh:
        INDEX.write_bytes(index)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--refresh-index', action='store_true')
    args = parser.parse_args()
    if args.out.exists():
        parser.error('Choose a new output directory')
    with tempfile.TemporaryDirectory() as temp:
        source = args.source or Path(temp)
        verify(source, args.source is None)
        build(source, args.out, args.refresh_index)


if __name__ == '__main__':
    main()

