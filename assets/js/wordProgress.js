import { wordKey } from './vocabManager.js';

// Validate even when the original book is absent on the receiving device.
// Use a namespace to keep user text distinct from hv- IDs and object properties.
function canonicalKey(key) {
  if (typeof key !== 'string' || key.length > 512 || /[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(key)) return false;
  try {
    if (key.startsWith('reading:')) return wordKey(key.slice(8),'reading') === key;
    if (key.startsWith('exact:')) return wordKey(key.slice(6),'word',true) === key;
    return wordKey(key.startsWith('literal:') ? key.slice(8) : key) === key;
  } catch { return false; }
}

function createWordProgress(manager) {
  // The resolver holds no user progress. Bind it to one manager and always
  // read the current snapshot, including after import, sync or account switch.
  const scope = manager.scope;
  function idFor(key) {
    if (!canonicalKey(key)) throw Error('无效的跨词书进度键');
    return manager.legacyIdForWordKey(key) ?? 'wk:' + key;
  }
  function keyFor(id) {
    if (typeof id !== 'string') return undefined;
    if (!id.startsWith('wk:')) return manager.wordKeyForLegacyId(id);
    const key = id.slice(3);
    return canonicalKey(key) ? key : undefined;
  }
  const ids = Object.freeze({
    has: id => typeof id === 'string' && manager.wordKeyForLegacyId(id) !== undefined,
    resolveWordKey: key => canonicalKey(key) ? idFor(key) : undefined
  });
  function lookup(progress,key) {
    const id = idFor(key);
    return Object.hasOwn(progress.items,id) ? progress.items[id] : undefined;
  }
  // Project one book into the existing scheduler/quiz ID space. Keep each
  // book's own translation and convert local confusable references as a unit.
  function project(rows) {
    const local = new Map(), used = new Set();
    for (const item of rows) {
      const key = wordKey(item.en,item.kind,item.caseSensitive);
      if (key !== item.wordKey) throw Error('词条与进度键不匹配');
      const id = idFor(key);
      if (local.has(item.id) || used.has(id)) throw Error('当前词书有重复词条');
      local.set(item.id,id);
      used.add(id);
    }
    return rows.map(item => ({
      ...item, sourceId:item.id, id:local.get(item.id),
      confusables:(item.confusables ?? []).map(id=>local.get(id)).filter(Boolean)
    }));
  }
  return Object.freeze({scope,ids,idFor,keyFor,lookup,project});
}

export { createWordProgress, canonicalKey };

