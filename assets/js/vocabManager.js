// One manager per local profile. No network, storage writes or global active user.
const builtinId = 'hydrovocab';
const keyPattern = /^[a-z][a-z0-9-]{0,63}$/;
const textField = (s, limit) => typeof s === 'string' && s.trim().length > 0 &&
  s.length <= limit && !/[\u0000-\u001f\u007f]/u.test(s);
function ensureBook(ok, code) {
  if (!ok) throw Object.assign(new Error(code), {code});
}

function wordKey(en, kind = 'word', caseSensitive = false) {
  ensureBook(typeof en === 'string', 'INVALID_EN');
  // NFC preserves superscripts and roots. NFKC would turn X² into X2.
  const value = en.normalize('NFC').trim().replace(/\s+/gu, ' ');
  ensureBook(textField(value, 256), 'INVALID_EN');
  if (kind === 'reading') return 'reading:' + value;
  if (caseSensitive) return 'exact:' + value;
  const key = value.replace(/[‘’]/gu, "'").toLowerCase();
  ensureBook(!/^(reading|exact|literal):/.test(key) || key.length <= 248, 'KEY_TOO_LONG');
  return /^(reading|exact|literal):/.test(key) ? 'literal:' + key : key;
}

// A local profile UUID is stable across relogins and is never a PAT or recovery code.
// Public book payloads may share a cache. Private books and state use this namespace.
function vocabScope(channel, profileId) {
  ensureBook(['guest','personal','class'].includes(channel) &&
    typeof profileId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(profileId), 'INVALID_PROFILE');
  return 'hydrovocab.v22.' + channel + '.' + profileId;
}

// The caller must verify signatures before passing a remote catalog.
function validateCatalog(catalog) {
  ensureBook(catalog?.schemaVersion === 1 && catalog.defaultBookId === builtinId &&
    textField(catalog.catalogVersion, 40) && Array.isArray(catalog.books) &&
    catalog.books.length <= 200, 'INVALID_CATALOG');
  const entries = new Map();
  for (const row of catalog.books) {
    const id = row?.id;
    ensureBook(typeof id === 'string' && keyPattern.test(id) && !id.startsWith('custom-') &&
      !entries.has(id) && textField(row.name, 100) && textField(row.version, 40) &&
      textField(row.category, 40) && row.builtin === (id === builtinId), 'INVALID_BOOK');
    ensureBook(row.path === (row.builtin ? 'data/vocabulary.json' : 'books/' + id + '.json'),
      'INVALID_BOOK_PATH');
    ensureBook(row.status === 'available' || (!row.builtin && row.status === 'pending'), 'INVALID_STATUS');
    if (row.status === 'available') {
      ensureBook(Number.isSafeInteger(row.total) && row.total > 0 && row.total <= 100000, 'INVALID_COUNT');
      if (!row.builtin) ensureBook(typeof row.sha256 === 'string' && /^[a-f0-9]{64}$/.test(row.sha256) &&
        Number.isSafeInteger(row.bytes) && row.bytes > 0 && row.bytes <= 12*1024*1024, 'INVALID_RESOURCE');
    }
    entries.set(id, Object.freeze({...row}));
  }
  ensureBook(entries.has(builtinId), 'MISSING_BUILTIN');
  return entries;
}

function normalizeItems(bookId, rows) {
  ensureBook(Array.isArray(rows) && rows.length > 0 && rows.length <= 100000, 'INVALID_COUNT');
  const ids = new Set(), keys = new Set();
  const result = rows.map((item, index) => {
    ensureBook(item && textField(item.zh, 4096), 'INVALID_TRANSLATION');
    const kind = item.kind ?? 'word';
    ensureBook(['word','phrase','abbr','reading'].includes(kind) &&
      (item.caseSensitive === undefined || typeof item.caseSensitive === 'boolean'), 'INVALID_KIND');
    const key = wordKey(item.en, kind, item.caseSensitive);
    ensureBook(item.wordKey === undefined || item.wordKey === key, 'WORD_KEY_MISMATCH');
    const id = item.id ?? (bookId + '-' + (index + 1));
    ensureBook(textField(id, 120) && !ids.has(id) && !keys.has(key) &&
      (bookId !== builtinId || /^hv-\d{3,}$/.test(id)), 'INVALID_OR_DUPLICATE_ENTRY');
    const tags = item.tags ?? [];
    ensureBook(Array.isArray(tags) && tags.length <= 32 &&
      tags.every(t => typeof t === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(t)), 'INVALID_TAGS');
    const labels = new Set(tags);
    if (kind === 'reading') labels.add('reading');
    else if (bookId === builtinId) labels.add('professional');
    if (bookId.startsWith('custom-')) labels.add('custom');
    ids.add(id);
    keys.add(key);
    return Object.freeze({...item, id, bookId, kind, wordKey:key, en:item.en.trim(),
      zh:item.zh.trim(), tags:Object.freeze([...labels])});
  });
  return Object.freeze(result);
}

function createVocabManager({catalog, builtin, channel, profileId, selectedBookId}) {
  const scope = vocabScope(channel, profileId);
  const entries = validateCatalog(catalog);
  // The installed signed hydro update can be newer than the bundled catalog.
  const home = normalizeItems(builtinId, builtin.items);
  ensureBook(home.length === builtin.meta.total, 'BUILTIN_COUNT_MISMATCH');
  const books = new Map([[builtinId, {items:home, version:String(builtin.meta.version ?? entries.get(builtinId).version)}]]);
  const legacy = new Map(home.map(w => [w.id, w.wordKey]));
  const aliases = new Map(home.map(w => [w.wordKey, w.id]));
  let current = builtinId;
  let preferred = selectedBookId ?? builtinId;

  function list() {
    return [...entries.values()].map(info => {
      const cached = books.get(info.id);
      const total = cached?.items.length ?? info.total;
      const readings = cached?.items.filter(w => w.kind === 'reading').length ?? info.readingCount;
      return {...info, total, readingCount:readings, wordCount:readings == null ? undefined : total-readings,
        installed:!!cached, installedVersion:cached?.version, active:current === info.id,
        downloadable:!info.builtin && info.status === 'available' && !info.id.startsWith('custom-')};
    });
  }
  function select(id) {
    ensureBook(books.has(id), 'BOOK_NOT_INSTALLED');
    preferred = current = id;
    return books.get(id).items;
  }
  // Commit in memory only after the entire payload passed validation.
  function install(payload) {
    const id = payload?.id;
    const custom = typeof id === 'string' && /^custom-[a-z0-9-]{1,56}$/.test(id);
    const info = entries.get(id);
    ensureBook(payload?.schemaVersion === 1 && id !== builtinId && textField(payload.version,40),
      'INVALID_PAYLOAD');
    if (custom) {
      ensureBook(payload.scope === scope && textField(payload.name,100), 'PROFILE_MISMATCH');
    } else {
      ensureBook(info?.status === 'available' && payload.version === info.version &&
        payload.items?.length === info.total, 'UNAVAILABLE_OR_STALE');
    }
    const items = normalizeItems(id, payload.items);
    if (custom) entries.set(id, Object.freeze({id,name:payload.name.trim(),category:'custom',
      builtin:false,version:payload.version,total:items.length,status:'available'}));
    books.set(id, {items, version:payload.version});
    if (preferred === id) current = id;
    return items;
  }
  function remove(id) {
    ensureBook(id !== builtinId && books.has(id), 'CANNOT_REMOVE');
    books.delete(id);
    if (id.startsWith('custom-')) entries.delete(id);
    if (preferred === id || current === id) select(builtinId);
  }
  function items(range = 'words') {
    ensureBook(['all','words','readings'].includes(range), 'INVALID_RANGE');
    const rows = books.get(current).items;
    return range === 'all' ? rows : rows.filter(w => (w.kind === 'reading') === (range === 'readings'));
  }
  return Object.freeze({scope,list,install,select,remove,items,
    current:()=>current, wordKeyForLegacyId:id=>legacy.get(id), legacyIdForWordKey:key=>aliases.get(key)});
}

export { createVocabManager, normalizeItems, validateCatalog, vocabScope, wordKey };

