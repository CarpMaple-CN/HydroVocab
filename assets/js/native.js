// The Android bridge is injected by Capacitor. Plain browsers need no npm runtime.
function createNativeBridge(cap = globalThis.Capacitor, timeoutMs = 5000) {
  const android = cap?.getPlatform?.() === 'android' && cap?.isNativePlatform?.() === true;
  function supports(plugin, method) {
    return android && !!cap.isPluginAvailable?.(plugin) &&
      typeof cap.Plugins?.[plugin]?.[method] === 'function';
  }
  async function call(plugin, method, params = {}, limit = timeoutMs) {
    if (!supports(plugin, method)) {
      throw Object.assign(new Error('当前环境不支持此原生功能'), {code: 'UNAVAILABLE'});
    }
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => cap.Plugins[plugin][method](params)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(
            new Error('原生调用超时，请重新检查存档状态'), {code: 'TIMEOUT'}
          )), limit);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // NativeBackup must compare expectedCommitId atomically before replacing a
  // private file. A delayed call must never replace a newer checkpoint.
  async function readBackup() {
    const result = await call('NativeBackup', 'readBackup');
    if (result?.json === null) return null;
    if (typeof result?.json !== 'string') throw new Error('原生存档返回格式异常');
    return JSON.parse(result.json);
  }
  async function writeBackup(archive, expectedCommitId) {
    const result = await call('NativeBackup', 'writeBackup', {
      json: JSON.stringify(archive), expectedCommitId
    });
    if (result?.commitId !== archive.commitId) throw new Error('原生存档未确认提交');
  }

  // File picker cancellation is distinct from importing an empty file.
  async function importFile() {
    const result = await call('NativeBackup', 'importFile', {}, 180000);
    if (result?.cancelled === true) return null;
    if (typeof result?.json !== 'string') throw new Error('未读取到文件内容');
    return result.json;
  }
  function exportFile(filename, json) {
    if (!/^[a-zA-Z0-9_.-]+\.json$/.test(filename) || typeof json !== 'string') {
      throw new Error('无效的导出文件');
    }
    return call('NativeBackup', 'exportFile', {filename, json}, 180000);
  }
  return Object.freeze({
    android,
    backupAvailable: supports('NativeBackup', 'readBackup') && supports('NativeBackup', 'writeBackup'),
    filesAvailable: supports('NativeBackup', 'importFile') && supports('NativeBackup', 'exportFile'),
    secureAvailable: supports('SecureStorage', 'getToken') && supports('SecureStorage', 'setToken') &&
      supports('SecureStorage', 'removeToken'),
    appInfo: () => call('App', 'getInfo'),
    readBackup, writeBackup, importFile, exportFile,
    // Never downgrade token storage to localStorage on a missing plugin.
    async getToken() {
      const result = await call('SecureStorage', 'getToken');
      if (result?.token === null || typeof result?.token === 'string') return result.token;
      throw new Error('凭据读取失败');
    },
    setToken(token) {
      if (typeof token !== 'string' || !token.trim()) throw new Error('凭据不能为空');
      return call('SecureStorage', 'setToken', {token: token.trim()});
    },
    removeToken: () => call('SecureStorage', 'removeToken')
  });
}

export { createNativeBridge };
