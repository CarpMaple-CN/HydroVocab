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

export { CONFIG, normalizeHttpsBase, updateBases };
