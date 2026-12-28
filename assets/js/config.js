// Public build defaults only. Never embed a PAT or signing secret here.
const CONFIG = Object.freeze({
  appId: 'com.hydrovocab.app',
  appName: 'HydroVocab',
  // Native builds must read the installed version through Capacitor App.
  apkBuildVersion: '2.0.0',
  webVersion: '1.1.0',
  vocabVersion: '1',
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
  "catalogVersion": "1.0.0",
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
      "name": "考研英语一",
      "category": "postgraduate",
      "version": "1",
      "builtin": false,
      "path": "books/kaoyan-1.json",
      "total": null,
      "sha256": null,
      "bytes": null,
      "status": "pending"
    },
    {
      "id": "kaoyan-2",
      "name": "考研英语二",
      "category": "postgraduate",
      "version": "1",
      "builtin": false,
      "path": "books/kaoyan-2.json",
      "total": null,
      "sha256": null,
      "bytes": null,
      "status": "pending"
    },
    {
      "id": "cet4",
      "name": "大学英语四级 CET-4",
      "category": "college",
      "version": "1",
      "builtin": false,
      "path": "books/cet4.json",
      "total": null,
      "sha256": null,
      "bytes": null,
      "status": "pending"
    },
    {
      "id": "cet6",
      "name": "大学英语六级 CET-6",
      "category": "college",
      "version": "1",
      "builtin": false,
      "path": "books/cet6.json",
      "total": null,
      "sha256": null,
      "bytes": null,
      "status": "pending"
    },
    {
      "id": "ielts",
      "name": "雅思 IELTS",
      "category": "international",
      "version": "1",
      "builtin": false,
      "path": "books/ielts.json",
      "total": null,
      "sha256": null,
      "bytes": null,
      "status": "pending"
    },
    {
      "id": "toefl",
      "name": "托福 TOEFL",
      "category": "international",
      "version": "1",
      "builtin": false,
      "path": "books/toefl.json",
      "total": null,
      "sha256": null,
      "bytes": null,
      "status": "pending"
    }
  ]
};

export { EMBEDDED_CATALOG, CONFIG, normalizeHttpsBase, updateBases };
