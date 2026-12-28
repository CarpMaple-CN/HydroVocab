import { freshProgress, rebuild, decode, validateSettings, createArchive, validateArchive, sameArchive } from './schema.js';
import { CONFIG } from './config.js';
import { createDatabase } from './database.js';
import { createNativeBridge } from './native.js';

const PROGRESS_KEY = CONFIG.storage.progressKey;
const OLD = CONFIG.storage.legacyProgressKey;
const BACKUPS = CONFIG.storage.snapshotsKey;
const iso=()=>new Date().toISOString();
function envelope(progress,settings) {
  return {app:'HydroVocab',schemaVersion:2,exportedAt:iso(),progress,settings};
}
function merge(a,b) {
  const p={...a,items:{...a.items},createdAt:[a.createdAt,b.createdAt].sort()[0]};
  for (const [id,r] of Object.entries(b.items)) {
    const local=p.items[id];
    if (!local || (r.legacy && (!local.legacy || r.legacy.lastSeen>local.legacy.lastSeen))) p.items[id]=r;
  }
  const events=new Map(a.history.map(e=>[e.eventId,e]));
  for (const e of b.history) {
    const prev=events.get(e.eventId);
    if (prev && (['id','mode','at','firstAttemptCorrect'].some(k=>prev[k]!==e[k]) ||
       (prev.rating && e.rating && prev.rating!==e.rating))) throw Error('同一答题记录存在冲突，合并已取消');
    if (!prev || (!prev.rating && (e.rating || e.retryCount>prev.retryCount))) events.set(e.eventId,e);
  }
  p.history=[...events.values()].sort((x,y)=>x.at-y.at);
  return rebuild(p);
}

// Keep the synchronous V1.1 API for the existing page. New callers should
// await initialize() before rendering and flush() before leaving the app.
function createStorage(ids, access = () => globalThis.localStorage, options = {}) {
  const db = options.database ?? createDatabase(ids);
  const native = options.native ?? createNativeBridge();
  const status = {
    local: 'pending', database: 'pending', native: native.backupAvailable ? 'pending' : 'unavailable',
    conflict: false, lastBackupAt: null
  };
  let raw = null, head = null, locked = true, lastSnapshot = 0;
  let tail = Promise.resolve(), started = false, generation = 0;
  const copy = value => JSON.parse(JSON.stringify(value));
  const hasStudy = p => Object.values(p.items).some(item => item.seen > 0);
  const conflict = () => {
    status.conflict = true;
    locked = true;
    throw new Error('本地存档存在分歧，请先导出并核对进度');
  };
  function enqueue(job) {
    tail = tail.then(job).catch(() => {
      locked = true;
      status.conflict = true;
    });
    return tail;
  }
  function pack(s) {
    const history = s.progress.history.map(e => [
      e.eventId, e.id, e.mode, e.rating, e.at, e.firstAttemptCorrect, e.retryCount
    ]);
    return {...s, progress: {...s.progress, history}};
  }
  function snapshots() {
    const list = JSON.parse(access().getItem(BACKUPS) ?? '[]');
    if (!Array.isArray(list) || list.length > CONFIG.storage.snapshotLimit) throw new Error('备份损坏');
    return list.map(s => {
      s.progress.history = s.progress.history.map(tuple => {
        if (!Array.isArray(tuple) || tuple.length !== 7) throw new Error('快照格式不符');
        const [eventId, id, mode, rating, at, firstAttemptCorrect, retryCount] = tuple;
        return {eventId, id, mode, rating, at, firstAttemptCorrect, retryCount};
      });
      return {...decode(s, ids, true), at: s.exportedAt};
    });
  }
  function put(key, value) {
    access().setItem(key, value);
    if (access().getItem(key) !== value) throw new Error('存储回读失败');
  }
  function verify() {
    if (locked || status.conflict || access().getItem(PROGRESS_KEY) !== raw) {
      throw new Error('存储已变更或不可用，请先导出并刷新');
    }
  }
  function backup() {
    if (!head) return;
    const before = envelope(head.progress, head.settings);
    const list = snapshots().slice(0, CONFIG.storage.snapshotLimit - 1)
      .map(s => ({...envelope(s.progress, s.settings), exportedAt: s.at}));
    put(BACKUPS, JSON.stringify([before, ...list].map(pack)));
    lastSnapshot = Date.now();
    status.lastBackupAt = before.exportedAt;
  }
  function localCommit(next) {
    verify();
    const serialized = JSON.stringify(next);
    put(PROGRESS_KEY, serialized);
    raw = serialized;
    head = next;
    status.local = 'ok';
  }
  function parseLocal(value) {
    const data = JSON.parse(value);
    if (Object.hasOwn(data, 'archiveVersion')) return validateArchive(data, ids);
    const decoded = decode(data, ids, true);
    if (!decoded.settings) throw new Error('存档缺少设置');
    return createArchive(decoded.progress, decoded.settings, ids);
  }
  function result() {
    const current = head ? copy({progress: head.progress, settings: head.settings}) :
      {progress: freshProgress(), settings: {dailyGoal: 60, wrongBoost: true}};
    if (locked) current.error = '本地存档异常，请先导出并核对副本';
    return current;
  }
  function load() {
    const ticket = ++generation;
    locked = true;
    head = null;
    raw = null;
    let legacyFallback = false;
    try {
      const local = access();
      raw = local.getItem(PROGRESS_KEY);
      if (raw !== null) {
        head = parseLocal(raw);
        locked = false;
        // Upgrade the old envelope once, retaining all V2 data and settings.
        if (!Object.hasOwn(JSON.parse(raw), 'archiveVersion')) localCommit(head);
      } else {
        locked = false;
        const old = local.getItem(OLD);
        const prefs = local.getItem(CONFIG.storage.legacySettingsKey);
        if (old !== null || prefs !== null) {
          const progress = old === null ? freshProgress() : decode(JSON.parse(old), ids, true).progress;
          const settings = prefs === null ? {dailyGoal: 60, wrongBoost: true} : JSON.parse(prefs);
          validateSettings(settings);
          legacyFallback = local.getItem(CONFIG.storage.legacyBackupKey) !== null;
          if (old !== null && !legacyFallback) {
            put(CONFIG.storage.legacyBackupKey, JSON.stringify({raw: old, prefs}));
          }
          const migrated = createArchive(progress, settings, ids);
          if (legacyFallback) head = migrated;
          else localCommit(migrated);
        }
      }
      status.local = head ? 'ok' : 'empty';
    } catch {
      status.local = 'error';
      locked = true;
    }
    started = true;
    const initial = head;
    enqueue(() => reconcile(ticket, initial, legacyFallback));
    return result();
  }

  // Never use wall-clock ordering for two different commits at one revision.
  function newest(records) {
    const ordered = records.filter(Boolean).sort((a,b) => b.revision - a.revision);
    for (let i = 1; i < ordered.length; i++) {
      const a = ordered[i - 1], b = ordered[i];
      if (a.revision === b.revision && !sameArchive(a, b)) conflict();
      if (a.revision === b.revision + 1 && a.parentId !== b.commitId) conflict();
    }
    return ordered[0] ?? null;
  }
  async function readReplica(key, read) {
    try {
      const value = await read();
      if (value !== null) validateArchive(value, ids);
      status[key] = value ? 'ok' : 'empty';
      return value;
    } catch {
      status[key] = 'error';
      return undefined;
    }
  }
  async function writeDb(record, previous, reset) {
    if (previous === undefined) return;
    try {
      if (!previous) await db.seedIfEmpty(record);
      else if (!sameArchive(record, previous)) await db.write(record, {allowReset: reset});
      status.database = 'ok';
    } catch (err) {
      status.database = 'error';
      if (err.code === 'CONFLICT' || err.code === 'EMPTY') conflict();
    }
  }
  async function writeNative(record, previous) {
    if (previous === undefined || !native.backupAvailable) return;
    try {
      if (previous && previous.revision > record.revision) conflict();
      if (!previous || !sameArchive(record, previous)) {
        await native.writeBackup(record, previous?.commitId ?? null);
      }
      status.native = 'ok';
      status.lastBackupAt = record.savedAt;
    } catch (err) {
      status.native = 'error';
      if (err.code === 'CONFLICT') conflict();
    }
  }
  async function reconcile(ticket, initial, legacyFallback) {
    const [primary, checkpoint] = await Promise.all([
      readReplica('database', () => db.read()),
      native.backupAvailable ? readReplica('native', () => native.readBackup()) : undefined
    ]);
    if (ticket !== generation || status.conflict) return;
    const best = legacyFallback ? newest([primary, checkpoint]) ?? initial :
      newest([initial, primary, checkpoint]);
    if (!best) return;
    if (best !== initial || legacyFallback) {
      if (head !== initial) conflict();
      if (locked) {
        // Do not overwrite an unreadable local value. Expose the verified
        // replica to initialize() and allow saving through saveDurable().
        head = best;
      } else {
        try {
          localCommit(best);
        } catch (err) {
          if (err.name !== 'QuotaExceededError') throw err;
          status.local = 'error';
          locked = true;
          head = best;
        }
        // Existing V1.1 pages already reload on a storage notification.
        if (!locked && best !== initial && typeof window !== 'undefined' && typeof StorageEvent === 'function') {
          window.dispatchEvent(new StorageEvent('storage', {key: options.progressKey ?? PROGRESS_KEY, newValue: raw}));
        }
      }
    }
    await writeDb(best, primary, true);
    await writeNative(best, checkpoint);
  }

  function save(progress, settings, critical = false) {
    verify();
    if (!critical && head && hasStudy(head.progress) && !hasStudy(progress)) {
      throw new Error('未确认清空，已保留当前进度');
    }
    const before = head;
    const next = createArchive({...progress, updatedAt: iso()}, settings, ids, before);
    let warning = false;
    const prior = critical ? access().getItem(BACKUPS) : null;
    if (critical) backup();
    else if (Date.now() - lastSnapshot >= CONFIG.storage.snapshotIntervalMs) {
      try { backup(); } catch { warning = true; }
    }
    try {
      localCommit(next);
    } catch (err) {
      if (critical && prior !== null && access().getItem(PROGRESS_KEY) === raw) put(BACKUPS, prior);
      throw err;
    }
    progress.updatedAt = next.progress.updatedAt;
    enqueue(async () => {
      if (status.conflict) return;
      const primary = status.database === 'error' ? await readReplica('database', () => db.read()) : before;
      await writeDb(next, primary, critical);
      const checkpoint = status.native === 'error' ? await readReplica('native', () => native.readBackup()) : before;
      if (checkpoint && newest([next, checkpoint]) !== next) conflict();
      await writeNative(next, checkpoint);
    });
    return warning;
  }

  function report() {
    return {...status, revision: head?.revision ?? 0, savedAt: head?.savedAt ?? null,
      studied: head ? Object.values(head.progress.items).filter(r => r.seen > 0).length : 0};
  }
  async function flush() {
    let pending;
    do {
      pending = tail;
      await pending;
    } while (pending !== tail);
    return report();
  }
  async function initialize() {
    if (!started) load();
    await flush();
    const data = result();
    if (!status.conflict && (status.database === 'ok' || status.native === 'ok')) delete data.error;
    return {...data, status: report()};
  }
  async function saveDurable(progress, settings, critical = false) {
    if (!started) throw new Error('请先加载学习进度');
    await flush();
    if (status.conflict) throw new Error('请先处理存档冲突');
    try {
      save(progress, settings, critical);
    } catch (err) {
      if (status.local !== 'error' && err.name !== 'QuotaExceededError') throw err;
      if (critical || status.database !== 'ok' && status.database !== 'empty') throw err;
      const next = createArchive({...progress, updatedAt: iso()}, settings, ids, head);
      await db.write(next);
      const before = head;
      head = next;
      locked = true;
      status.local = 'error';
      progress.updatedAt = next.progress.updatedAt;
      await writeNative(next, before);
    }
    const state = await flush();
    if (state.conflict) throw new Error('进度存在冲突，请先保留副本');
    return state;
  }
  return {load, save, snapshots, initialize, flush, saveDurable, report, inspect: () => db.inspect()};
}

// The original Android backup and GitHub vault belong only to personal slot 1.
// Other namespaces cannot fall through to the primary local keys or database.
function createProfileStorage(resolver,{access=()=>globalThis.localStorage,
    factory=()=>globalThis.indexedDB,native}={}) {
  const {scope,ids}=resolver;
  if (!/^hydrovocab\.v22\.(guest|personal|class)\.[A-Za-z0-9_-]{1,80}$/.test(scope) ||
      typeof ids?.resolveWordKey!=='function') throw Error('档案标识无效');
  const primary=scope==='hydrovocab.v22.personal.1';
  const prefix=primary?'':scope+'.';
  const scoped=()=>({
    getItem:key=>access().getItem(prefix+key),
    setItem:(key,value)=>access().setItem(prefix+key,value)
  });
  const database=createDatabase(ids,{factory:()=>({
    open:(name,version)=>factory().open(prefix+name,version)
  })});
  const progressKey=prefix+PROGRESS_KEY;
  const store=createStorage(ids,scoped,{database,progressKey,
    native:primary?native:{backupAvailable:false}});
  const key=scope+'.bookPreferences';
  function preferences(){
    const value=access().getItem(key);
    return value===null?null:bookPreferences(JSON.parse(value));
  }
  function selectBook({bookId,tags=[],unmastered=false,wrong=false,due=false}){
    const value=bookPreferences({bookId,tags,unmastered,wrong,due,updatedAt:iso()});
    return savePreferences(value);
  }
  // Remote preferences are applied only after the caller confirms a pull.
  function savePreferences(value){
    const checked=bookPreferences(value);
    const raw=JSON.stringify(checked);
    access().setItem(key,raw);
    if(access().getItem(key)!==raw)throw Error('词书设置保存失败');
    return checked;
  }
  return Object.freeze({...store,scope,progressKey,preferences,selectBook,savePreferences});
}

// Strict, bounded metadata only. No definitions, display names or credentials.
function bookPreferences(input){
  const fields=['bookId','tags','unmastered','wrong','due','updatedAt'];
  const validTags=['syllabus','high_frequency','polysemy','confusable','professional',
    'phrase','reading','custom'];
  if (!input || typeof input!=='object' || Array.isArray(input) ||
      Object.keys(input).length!==fields.length || !fields.every(k=>Object.hasOwn(input,k)) ||
      typeof input.bookId!=='string' || !/^[a-z][a-z0-9-]{0,63}$/.test(input.bookId) ||
      !Array.isArray(input.tags) || input.tags.length>validTags.length ||
      !input.tags.every(t=>validTags.includes(t)) || new Set(input.tags).size!==input.tags.length ||
      !['unmastered','wrong','due'].every(k=>typeof input[k]==='boolean') ||
      typeof input.updatedAt!=='string' || !Number.isFinite(Date.parse(input.updatedAt)) ||
      new Date(input.updatedAt).toISOString()!==input.updatedAt) throw Error('词书设置格式错误');
  const {bookId,tags,unmastered,wrong,due,updatedAt}=input;
  return {bookId,tags:[...tags],unmastered,wrong,due,updatedAt};
}
export { PROGRESS_KEY, createStorage, merge, createProfileStorage, bookPreferences };
