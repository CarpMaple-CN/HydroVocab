// Public build defaults only. Never embed a PAT or signing secret here.
const CONFIG = Object.freeze({
  appId: 'com.hydrovocab.app',
  appName: 'HydroVocab',
  // Native builds must read the installed version through Capacitor App.
  apkBuildVersion: '2.2.1',
  webVersion: '3.1.0',
  vocabVersion: '2',
  storage: Object.freeze({
    schemaVersion: 2,
    progressKey: 'hydrovocab.progress.v2',
    snapshotsKey: 'hydrovocab.progress.v2.snapshots',
    legacyProgressKey: 'hydrovocab.progress.v1',
    legacySettingsKey: 'hydrovocab.settings.v1',
    legacyBackupKey: 'hydrovocab.progress.v1.original',
    databaseName: 'hydrovocab',
    databaseVersion: 1,
    snapshotLimit: 3,
    snapshotIntervalMs: 300000,
    importLimitBytes: 24 * 1024 * 1024
  }),
  updates: Object.freeze({
    customBaseUrl: '',
    owner: '',
    repository: 'HydroVocab',
    ref: 'main',
    manifest: 'version.json',
    signature: 'version.sig',
    publicKey: '',
    timeoutMs: 4000,
    cdnHosts: Object.freeze(['fastly.jsdelivr.net', 'testingcf.jsdelivr.net'])
  }),
  github: Object.freeze({
    apiBaseUrl: 'https://api.github.com',
    owner: '',
    repository: 'hydrovocab-backup',
    branch: 'main',
    file: 'hydrovocab-progress.json',
    timeoutMs: 8000
  })
});

// Custom bases point directly at the directory containing version.json.
// Reject embedded credentials, query tokens and fragments before any request.
function normalizeHttpsBase(value) {
  const url = new URL(value.trim());
  if (url.protocol !== 'https:' || url.username || url.password ||
      url.href.includes('?') || url.href.includes('#')) {
    throw new TypeError('请填写不含凭据、查询参数或片段的 HTTPS 地址');
  }
  return url.href.replace(/\/+$/, '');
}

// Only public read-only resources use these bases. Never pass sync credentials.
function updateBases(options = {}) {
  const { customBaseUrl, owner, repository, ref } = { ...CONFIG.updates, ...options };
  const bases = new Set();
  if (typeof customBaseUrl === 'string' && customBaseUrl.trim()) {
    try {
      bases.add(normalizeHttpsBase(customBaseUrl));
    } catch {
      // A stale custom setting must not block the remaining public routes.
    }
  }
  const segment = value => typeof value === 'string' &&
    /^[A-Za-z0-9_.-]+$/.test(value) && value !== '.' && value !== '..';
  if (segment(owner) && segment(repository) && segment(ref)) {
    const repo = owner + '/' + repository;
    for (const host of CONFIG.updates.cdnHosts) {
      bases.add('https://' + host + '/gh/' + repo + '@' + ref + '/updates');
    }
    bases.add('https://raw.githubusercontent.com/' + repo + '/' + ref + '/updates');
  }
  return Array.from(bases);
}

// Offline index only. Dictionary payloads stay outside the shell.
const EMBEDDED_CATALOG = {
  "schemaVersion": 1,
  "catalogVersion": "1.1.0",
  "defaultBookId": "hydrovocab",
  "books": [
    {
      "id": "hydrovocab",
      "name": "水文专业英语",
      "category": "professional",
      "version": "1",
      "builtin": true,
      "path": "data/vocabulary.json",
      "total": 174,
      "readingCount": 13,
      "wordCount": 161,
      "status": "available"
    },
    {
      "id": "kaoyan-1",
      "name": "考研英语一 · 共用基础词表",
      "category": "postgraduate",
      "version": "2",
      "builtin": false,
      "path": "books/kaoyan-1.json",
      "total": 4801,
      "sha256": "abd0408db546a4695c4c79c63b93bbe0dda17cf8ea832a56d45d6e2e6fda3ebc",
      "bytes": 875987,
      "status": "available",
      "highFrequencyCount": 1642
    },
    {
      "id": "kaoyan-2",
      "name": "考研英语二 · 共用基础词表",
      "category": "postgraduate",
      "version": "2",
      "builtin": false,
      "path": "books/kaoyan-2.json",
      "total": 4801,
      "sha256": "5755beb6f3c21db327ade8b22cde11b4953aa0dc1e39384ed354964e79defa98",
      "bytes": 875987,
      "status": "available",
      "highFrequencyCount": 1642
    },
    {
      "id": "cet4",
      "name": "大学英语四级 CET-4",
      "category": "college",
      "version": "2",
      "builtin": false,
      "path": "books/cet4.json",
      "total": 3849,
      "sha256": "8cd4137f6849b66d345a5c58cf141d5b85a7d687883fdbd3456db7ef2216ed78",
      "bytes": 711034,
      "status": "available",
      "highFrequencyCount": 1670
    },
    {
      "id": "cet6",
      "name": "大学英语六级 CET-6",
      "category": "college",
      "version": "2",
      "builtin": false,
      "path": "books/cet6.json",
      "total": 5407,
      "sha256": "75d63c83dcb2918181b3f25ff18b8b5d5c31405f9fe37c6cdb0752bc9ff79012",
      "bytes": 974758,
      "status": "available",
      "highFrequencyCount": 1539
    },
    {
      "id": "ielts",
      "name": "雅思 IELTS",
      "category": "international",
      "version": "2",
      "builtin": false,
      "path": "books/ielts.json",
      "total": 5040,
      "sha256": "040628b60b34098b314cd812d3f933d09a6bfe79e598f4e7408babc6e31a9e53",
      "bytes": 911034,
      "status": "available",
      "highFrequencyCount": 1389
    },
    {
      "id": "toefl",
      "name": "托福 TOEFL",
      "category": "international",
      "version": "2",
      "builtin": false,
      "path": "books/toefl.json",
      "total": 6974,
      "sha256": "54bfaf6b6b3ad3b3af1671ef7d2fea350c3a836c415bf46c80c523d29ba4f5eb",
      "bytes": 1214667,
      "status": "available",
      "highFrequencyCount": 1100
    }
  ],
  "source": {
    "url": "https://github.com/skywind3000/ECDICT",
    "sha256": "d1ecbdf9ee2b920afb6f430ca6b6bb9f559588cf0dff86e04bd255f9390843cc",
    "frequency": "通用语料前3000名，优先 frq，缺失时采用 bnc，非真题频次",
    "note": "ECDICT 考试标签参考词表，考研英语一、二共用 ky 基础词表"
  }
};

export { EMBEDDED_CATALOG, CONFIG, normalizeHttpsBase, updateBases };
