import { CONFIG, normalizeHttpsBase } from './config.js';
import { createNetwork, decodeText } from './network.js';
import { createNativeBridge } from './native.js';

function requireValid(ok, code = 'INVALID_UPDATE') {
  if (!ok) throw Object.assign(new Error(code), {code});
}

// Decimal components, not floating point: 2.10 > 2.9.
function compareVersions(a, b) {
  function parts(value) {
    requireValid(typeof value === 'string' && /^\d{1,12}(\.\d{1,12}){0,3}$/.test(value), 'VERSION');
    return value.split('.').map(Number);
  }
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const delta = (x[i] || 0) - (y[i] || 0);
    if (delta) return Math.sign(delta);
  }
  return 0;
}

function indexById(rows, pattern) {
  requireValid(Array.isArray(rows) && rows.length > 0);
  const result = new Map();
  for (const row of rows) {
    requireValid(typeof row?.id === 'string' && pattern.test(row.id) && !result.has(row.id));
    result.set(row.id, row);
  }
  return result;
}

function mergeVocabulary(current, patch) {
  const items = indexById(current.items, /^hv-\d{3,}$/);
  const sections = indexById(current.sections, /^sec-\d+$/);
  const incoming = indexById(patch.items, /^hv-\d{3,}$/);
  requireValid(patch.meta?.total === incoming.size);
  for (const [id, section] of indexById(patch.sections, /^sec-\d+$/)) {
    requireValid(typeof section.title === 'string' && section.title.trim());
    sections.set(id, section);
  }
  // A missing ID never deletes a learned word. IDs cannot be repurposed.
  for (const [id, item] of incoming) {
    const old = items.get(id);
    if (old) requireValid(old.en === item.en && old.kind === item.kind, 'ID_REUSED');
    requireValid(['word','phrase','abbr','reading'].includes(item.kind));
    for (const key of ['en','zh','sectionId']) {
      requireValid(typeof item[key] === 'string' && item[key].trim());
    }
    requireValid(sections.has(item.sectionId));
    for (const key of ['pos','group','phonetic','sectionTitle']) {
      if (key in item) requireValid(typeof item[key] === 'string');
    }
    for (const key of ['notes','flags','zhParts','examples','confusables']) {
      if (key in item) requireValid(Array.isArray(item[key]) && item[key].every(s => typeof s === 'string'));
    }
    for (const key of ['collocations','professionalExamples','sections']) {
      if (key in item) requireValid(Array.isArray(item[key]));
    }
    if (item.sections) requireValid(item.sections.every(s => sections.has(s?.id) && typeof s.title === 'string'));
    items.set(id, {...old, ...item});
  }
  for (const item of items.values()) {
    requireValid((item.confusables || []).every(id => items.has(id)), 'UNKNOWN_REFERENCE');
  }
  return {meta: {...current.meta, total: items.size}, sections: [...sections.values()], items: [...items.values()]};
}

function base64(text) {
  return Uint8Array.from(atob(text.trim()), c => c.charCodeAt(0));
}

// version.sig = Base64 RSA-PSS/SHA-256 over the exact version.json bytes.
// The SPKI public key must be bundled with the app, never fetched from a mirror.
async function readManifest(get, publicKey) {
  requireValid(publicKey && globalThis.crypto?.subtle, 'NO_TRUST_KEY');
  const [raw, signature] = await Promise.all([get('version.json'), get('version.sig')]);
  const key = await crypto.subtle.importKey('spki', base64(publicKey),
    {name:'RSA-PSS', hash:'SHA-256'}, false, ['verify']);
  const valid = await crypto.subtle.verify({name:'RSA-PSS', saltLength:32},
    key, base64(decodeText(signature)), raw);
  requireValid(valid, 'SIGNATURE');
  const m = JSON.parse(decodeText(raw));
  requireValid(m.appId === CONFIG.appId && m.format === 1);
  for (const field of ['minApkVersion','apkVersion','webVersion','vocabVersion']) {
    compareVersions(m[field], '0');
  }
  requireValid(compareVersions(m.apkVersion, m.minApkVersion) >= 0);
  for (const hash of [m.vocabSha256, m.webSha256]) {
    requireValid(typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash));
  }
  requireValid(Array.isArray(m.apkUrls) && m.apkUrls.length > 0);
  m.apkUrls = m.apkUrls.map(normalizeHttpsBase);
  return m;
}

async function verified(get, name, expected) {
  const data = await get(name);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  requireValid(Array.from(digest, b => b.toString(16).padStart(2,'0')).join('') === expected, 'HASH');
  return data;
}

// Dedicated database. A failed transaction never touches the progress stores.
function vocabularyCache() {
  function transaction(next) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('hydrovocab.resources', 1);
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        reject(new Error('CACHE_TIMEOUT'));
      }, 4000);
      request.onupgradeneeded = () => {
        if (expired) request.transaction.abort();
        else request.result.createObjectStore('vocabulary');
      };
      request.onerror = () => { clearTimeout(timer); reject(request.error); };
      request.onsuccess = () => {
        clearTimeout(timer);
        const db = request.result;
        if (expired) { db.close(); return; }
        try {
          const tx = db.transaction('vocabulary', next ? 'readwrite' : 'readonly');
          const store = tx.objectStore('vocabulary');
          const read = store.get('active');
          let result;
          tx.oncomplete = () => resolve(result);
          tx.onabort = () => reject(tx.error || new Error('CACHE_CONFLICT'));
          read.onsuccess = () => {
            result = read.result;
            if (!next) return;
            try {
              requireValid((result?.version ?? null) === next.expected, 'CACHE_CONFLICT');
              store.put(next.value, 'active');
              result = next.value;
            } catch { tx.abort(); }
          };
        } finally { db.close(); }
      };
    });
  }
  return {read: () => transaction(), save: (value, expected) => transaction({value, expected})};
}

function createUpdater(builtin, {
  network = createNetwork(), native = createNativeBridge(), cache = vocabularyCache(),
  publicKey = CONFIG.updates.publicKey, webVersion = CONFIG.webVersion,
  vocabVersion = CONFIG.vocabVersion, stageWeb = null
} = {}) {
  let active = {version:vocabVersion, data:builtin};
  let expected = null, loading, checking;
  const manifest = get => readManifest(get, publicKey);
  function load() {
    if (!loading) loading = (async () => {
      try {
        const saved = await cache.read();
        expected = saved?.version ?? null;
        if (saved && compareVersions(saved.version, vocabVersion) > 0) {
          active = {version:saved.version, data:mergeVocabulary(builtin, saved.data)};
        }
      } catch { /* No cache or damaged cache: keep bundled data. */ }
      return active.data;
    })();
    return loading;
  }
  async function run() {
    await load();
    if (!publicKey) return {state:'disabled', reason:'NO_TRUST_KEY'};
    let m;
    try {
      const apk = native.android ? (await native.appInfo()).version : null;
      if (native.android) compareVersions(apk, '0');
      // A newer bundled Web version must not block a separate vocabulary fix.
      // Each resource below has its own monotonic version guard.
      m = await network.first(manifest);
      if (apk && compareVersions(m.minApkVersion, apk) > 0) {
        return {state:'apk-required', version:m.apkVersion, urls:m.apkUrls};
      }
    } catch (error) {
      return {state:'offline', reason:error.code || 'CHECK_FAILED', errors:error.errors};
    }
    const result = {state:'current', errors:[]};
    if (compareVersions(m.vocabVersion, active.version) > 0) {
      try {
        const data = await network.first(async get => {
          const raw = await verified(get, 'vocabulary.json', m.vocabSha256);
          return mergeVocabulary(active.data, JSON.parse(decodeText(raw)));
        });
        const next = {version:m.vocabVersion, data};
        await cache.save(next, expected);
        active = next;
        expected = next.version;
        result.vocabulary = data;
        result.state = 'vocabulary-updated';
      } catch (e) { result.errors.push(e.code || 'CACHE_FAILED'); }
    }
    if (compareVersions(m.webVersion, webVersion) > 0) {
      result.webVersion = m.webVersion;
      result.state = 'web-available';
      if (native.android && stageWeb) {
        try {
          const zip = await network.first(get => verified(get, 'web-update.zip', m.webSha256));
          // No native side effect inside a timeout/fallback loop. Activation is manual.
          await stageWeb(zip, m);
          result.state = 'web-staged';
        } catch (e) { result.errors.push(e.code || 'STAGE_FAILED'); }
      }
    }
    if (result.errors.length && result.state === 'current') result.state = 'offline';
    return result;
  }
  function check() {
    if (!checking) checking = run().finally(() => { checking = null; });
    return checking;
  }
  async function probe(get) {
    if (publicKey) return manifest(get);
    // Connectivity only. Unverified bytes never reach the install path.
    const m = JSON.parse(decodeText(await get('version.json')));
    requireValid(m.appId === CONFIG.appId && m.format === 1);
  }
  return {load, check, current: () => active.data, diagnose: base => network.diagnose(probe, base)};
}

export { createUpdater, compareVersions, mergeVocabulary, vocabularyCache, readManifest };
