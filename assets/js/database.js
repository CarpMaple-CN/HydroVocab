import { CONFIG } from './config.js';
import { createArchive, validateArchive, sameArchive } from './schema.js';

// One object store holds the current revision and the previous three.
// A single readwrite transaction serializes competing tabs and rotates history.
const STORE = 'archives';
const LIMIT = CONFIG.storage.snapshotLimit + 1;

function databaseError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function openDatabase(factory, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!factory) throw databaseError('UNAVAILABLE', '当前环境不支持 IndexedDB');
    const request = factory.open(CONFIG.storage.databaseName, CONFIG.storage.databaseVersion);
    let finished = false;
    const timer = setTimeout(() => fail(databaseError('TIMEOUT', '打开本地数据库超时')), timeoutMs);
    function fail(error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(error);
    }
    request.onblocked = () => fail(databaseError('BLOCKED', '数据库升级被阻止，请关闭其他页面'));
    request.onerror = () => fail(request.error);
    request.onupgradeneeded = event => {
      if (finished) {
        request.transaction.abort();
        return;
      }
      if (event.oldVersion === 0) request.result.createObjectStore(STORE, {keyPath: 'revision'});
    };
    request.onsuccess = () => {
      const db = request.result;
      if (finished || !db.objectStoreNames.contains(STORE)) {
        db.close();
        fail(databaseError('STRUCTURE', '数据库结构异常，已保留原数据'));
        return;
      }
      finished = true;
      clearTimeout(timer);
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

// Only resolve on transaction completion. An individual request may succeed
// before a quota error aborts the entire transaction.
function transact(db, mode, operation) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    let result, failure;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure || tx.error || databaseError('ABORT', '本地事务已中止'));
    function guard(fn) {
      return event => {
        try {
          fn(event);
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
    }
    guard(() => operation(tx.objectStore(STORE), value => { result = value; }, guard))();
  });
}

function createDatabase(ids, {factory = () => globalThis.indexedDB, timeoutMs = 4000} = {}) {
  let tail = Promise.resolve();
  function enqueue(mode, operation) {
    const work = tail.then(async () => {
      const db = await openDatabase(factory(), timeoutMs);
      try {
        return await transact(db, mode, operation);
      } finally {
        db.close();
      }
    });
    // A rejected operation must not poison later reads or retries.
    tail = work.catch(() => undefined);
    return work;
  }

  function read() {
    return enqueue('readonly', (store, done, guard) => {
      store.openCursor(null, 'prev').onsuccess = guard(({target}) => {
        const cursor = target.result;
        done(cursor ? validateArchive(cursor.value, ids) : null);
      });
    });
  }

  // Read-only recovery path. Never silently turn corruption into empty progress.
  function inspect() {
    return enqueue('readonly', (store, done, guard) => {
      const valid = [], damaged = [];
      store.openCursor(null, 'prev').onsuccess = guard(({target}) => {
        const cursor = target.result;
        if (!cursor) {
          done({valid, damaged});
          return;
        }
        try {
          valid.push(validateArchive(cursor.value, ids));
        } catch {
          damaged.push(cursor.primaryKey);
        }
        cursor.continue();
      });
    });
  }

  function append(store, candidate, done, guard) {
    store.add(candidate).onsuccess = guard(() => {
      store.getAllKeys().onsuccess = guard(({target}) => {
        for (const key of target.result.slice(0, -LIMIT)) store.delete(key);
        done(candidate);
      });
    });
  }

  async function write(record, {allowReset = false, seed = false} = {}) {
    // Capture synchronously, before waiting for earlier queued writes.
    const candidate = typeof structuredClone === 'function'
      ? structuredClone(record) : JSON.parse(JSON.stringify(record));
    validateArchive(candidate, ids);
    return enqueue('readwrite', (store, done, guard) => {
      store.openCursor(null, 'prev').onsuccess = guard(({target}) => {
        const cursor = target.result;
        if (cursor) {
          const head = validateArchive(cursor.value, ids);
          if (sameArchive(candidate, head)) {
            done(head);
            return;
          }
          if (seed || candidate.revision !== head.revision + 1 ||
              candidate.parentId !== head.commitId) {
            throw databaseError('CONFLICT', '已有其他进度写入，请重新读取并合并');
          }
          const hasStudy = p => Object.values(p.items).some(item => item.seen > 0);
          if (!allowReset && hasStudy(head.progress) && !hasStudy(candidate.progress)) {
            throw databaseError('EMPTY', '未确认清空，已保留当前进度');
          }
        } else if (!seed && candidate.revision !== 1) {
          throw databaseError('MISSING', '主存档缺失，请先校验镜像再恢复');
        }
        append(store, candidate, done, guard);
      });
    });
  }

  // A complete mirror can initialize an empty DB at its existing revision.
  // If another tab populated it first, write() refuses to overwrite that head.
  const seedIfEmpty = record => write(record, {seed: true});

  // Explicit recovery only. Recheck the damaged head and selected snapshot
  // under the same write lock. Never replace a concurrently repaired archive.
  function recover(damagedRevision, snapshotRevision, commitId) {
    return enqueue('readwrite', (store, done, guard) => {
      store.openCursor(null, 'prev').onsuccess = guard(({target}) => {
        const cursor = target.result;
        if (!cursor || cursor.primaryKey !== damagedRevision ||
            !Number.isSafeInteger(damagedRevision) || !(snapshotRevision < damagedRevision)) {
          throw databaseError('CONFLICT', '存档状态已变化，请重新检查');
        }
        try {
          validateArchive(cursor.value, ids);
        } catch {
          // A newer archive format may be valid in another app version.
          if (cursor.value?.archiveVersion !== 1 || cursor.value?.progress?.schemaVersion !== 2) {
            throw databaseError('UNSUPPORTED', '无法确认损坏存档的版本，请先保留原数据');
          }
          store.get(snapshotRevision).onsuccess = guard(({target: request}) => {
            const backup = validateArchive(request.result, ids);
            if (backup.commitId !== commitId) {
              throw databaseError('CONFLICT', '所选快照已变化');
            }
            const restored = createArchive(backup.progress, backup.settings, ids, backup);
            restored.revision = damagedRevision + 1;
            validateArchive(restored, ids);
            append(store, restored, done, guard);
          });
          return;
        }
        throw databaseError('CONFLICT', '最新存档仍然有效，已取消恢复');
      });
    });
  }
  return {read, inspect, write, seedIfEmpty, recover};
}

// Persistence is advisory. Call request=true only on an explicit user action.
async function storagePersistence(request = false) {
  try {
    const storage = globalThis.navigator?.storage;
    if (!storage?.persisted) return null;
    if (await storage.persisted()) return true;
    return request && storage.persist ? await storage.persist() : false;
  } catch {
    return null;
  }
}

export { createDatabase, storagePersistence };
