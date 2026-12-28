import { applyEvent } from './scheduler.js';

const now = () => new Date().toISOString();
const freshProgress = () => ({
  schemaVersion:2, appVersion:'1.1.0', vocabularyId:'hydrovocab',
  createdAt:now(), updatedAt:now(), items:{}, history:[]
});
const dims = () => ({enToZh:0,zhToEn:0,spelling:0});
const counts = () => ({attempts:0,correct:0,incorrect:0});
function blank(legacy=null) {
  return {
    seen:0,lastRating:null,lastSeen:0,mastery:dims(),streak:dims(),
    selfAssessment:{known:0,fuzzy:0,unknown:0},
    objective:{zhToEn:counts(),spelling:counts()},legacy,fsrs:null
  };
}
function check(ok, message='数据格式或计数不符') {
  if (!ok) throw Error(message);
}
function object(v) {
  check(v && typeof v==='object' && !Array.isArray(v));
  const prototype = Object.getPrototypeOf(v);
  check(prototype === Object.prototype || prototype === null);
}
function fields(v, names) {
  object(v);
  const keys=names.split(' ');
  check(Object.keys(v).length===keys.length && keys.every(k=>Object.hasOwn(v,k)), '字段缺失或包含未知字段');
}
function integer(n,max=Number.MAX_SAFE_INTEGER) {
  check(Number.isSafeInteger(n) && n>=0 && n<=max);
}
function date(s) {
  check(typeof s==='string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s);
}
function validateSettings(s) {
  fields(s,'wrongBoost dailyGoal');
  check(typeof s.wrongBoost==='boolean' && [30,60,90].includes(s.dailyGoal));
}
const ratings=['known','fuzzy','unknown'];
function validateLegacy(r) {
  fields(r,'seen knownCount fuzzyCount unknownCount choiceMisses mastery streak lastRating lastSeen');
  for (const k of ['seen','knownCount','fuzzyCount','unknownCount','choiceMisses','streak']) integer(r[k]);
  integer(r.lastSeen,8640000000000000);
  integer(r.mastery,5);
  check(r.seen===r.knownCount+r.fuzzyCount+r.unknownCount && r.choiceMisses<=r.seen && r.streak<=r.knownCount);
  check(r.seen ? ratings.includes(r.lastRating) : r.lastRating===null);
}
// Preserve cumulative V1 totals even if the old history was capped at 4000.
function rebuild(p) {
  const items={};
  for (const [id,r] of Object.entries(p.items)) items[id]=blank(r.legacy);
  const totals={};
  for (const e of p.history) {
    if (e.eventId.startsWith('v1:')) {
      const t=totals[e.id] ??= {known:0,fuzzy:0,unknown:0};
      t[e.rating]++;
    }
    const r=items[e.id] ??= blank();
    applyEvent(r,e);
  }
  for (const [id,r] of Object.entries(items)) {
    if (!r.legacy) continue;
    const l=r.legacy;
    for (const k of ratings) {
      const extra=Math.max(0,l[k+'Count']-(totals[id]?.[k]||0));
      r.selfAssessment[k]+=extra;
      r.seen+=extra;
    }
    integer(r.seen);
    if (l.lastSeen>r.lastSeen) {
      r.lastSeen=l.lastSeen;
      r.lastRating=l.lastRating;
    }
  }
  p.items=items;
  return p;
}
function migrate(p) {
  const out=freshProgress(), occurrences=new Map();
  out.createdAt=p.createdAt;
  out.updatedAt=p.updatedAt;
  for (const [id,r] of Object.entries(p.items)) out.items[id]=blank(r);
  out.history=p.history.map(e=>{
    const base=['v1',e.id,e.mode,e.rating,e.at].join(':');
    const n=(occurrences.get(base)||0)+1;
    occurrences.set(base,n);
    return {...e,eventId:base+':'+n,firstAttemptCorrect:null,retryCount:0};
  });
  return rebuild(out);
}
function same(a,b) {
  if (a===b) return true;
  if (!a || !b || typeof a!=='object' || typeof b!=='object' || Array.isArray(a)!==Array.isArray(b)) return false;
  return Object.keys(a).length===Object.keys(b).length &&
    Object.keys(a).every(k=>Object.hasOwn(b,k) && same(a[k],b[k]));
}
// Recompute derived counters rather than trusting imported aggregates.
function decode(input, ids, allowEmpty=false) {
  object(input);
  let p=input, settings;
  if (Object.hasOwn(input,'progress')) {
    fields(input,'app schemaVersion exportedAt progress settings');
    check(input.app==='HydroVocab' && input.schemaVersion===input.progress?.schemaVersion);
    date(input.exportedAt);
    settings=input.settings;
    validateSettings(settings);
    p=input.progress;
  }
  const old=p.schemaVersion===1;
  check(old || p.schemaVersion===2,'不支持的数据版本');
  fields(p,'schemaVersion createdAt updatedAt items history'+(old?'':' appVersion vocabularyId'));
  if (!old) check(p.appVersion==='1.1.0' && p.vocabularyId==='hydrovocab');
  date(p.createdAt);
  date(p.updatedAt);
  object(p.items);
  check(Array.isArray(p.history));
  // V1.1 stored a null placeholder on every item. Only accept that legacy
  // shape for a complete pre-spelling archive, never a partially erased plan.
  const unscheduled = !old && Object.values(p.items).every(r => r?.fsrs === null);
  // Only explicit multi-book resolvers accept portable word keys.
  // Legacy callers retain their strict allowlist and original event IDs.
  const aliases=new Map();
  for (const [id,r] of Object.entries(p.items)) {
    check(!['__proto__','prototype','constructor'].includes(id),'包含未知词条');
    if (!old && id.startsWith('wk:') && typeof ids.resolveWordKey==='function') {
      const target=ids.resolveWordKey(id.slice(3));
      check(target===id || (typeof target==='string' && /^hv-\d{3,}$/.test(target) && ids.has(target)),
        '无效的跨词书进度键');
      check(r?.legacy===null,'旧版累计记录必须保留原始编号');
      if (target!==id) aliases.set(id,target);
    } else check(ids.has(id),'包含未知词条');
    if (old) validateLegacy(r);
    else {
      fields(r,'seen lastRating lastSeen mastery streak selfAssessment objective legacy fsrs');
      if (r.legacy!==null) validateLegacy(r.legacy);
      if (r.fsrs !== null) {
        fields(r.fsrs,'algorithm enToZh zhToEn spelling');
        check(r.fsrs.algorithm === 'sm2-v1');
        for (const key of ['enToZh','zhToEn','spelling']) {
          const plan = r.fsrs[key];
          if (plan === null) continue;
          fields(plan,'lastReviewAt nextReviewAt intervalMs ease repetitions');
          integer(plan.lastReviewAt,8640000000000000);
          integer(plan.nextReviewAt,8640000000000000);
          integer(plan.intervalMs,365*86400000);
          integer(plan.ease,300);
          integer(plan.repetitions);
          check(plan.ease >= 130 && plan.intervalMs > 0 && plan.nextReviewAt >= plan.lastReviewAt);
        }
      }
      integer(r.seen);
    }
  }
  const used=new Set();
  for (const e of p.history) {
    fields(e,'id mode rating at'+(old?'':' eventId firstAttemptCorrect retryCount'));
    check(typeof e.id === 'string' && Object.hasOwn(p.items,e.id));
    check(['en-zh','zh-en'].includes(e.mode) || (!old && !unscheduled && e.mode === 'spelling'));
    integer(e.at,8640000000000000);
    if (old) { check(ratings.includes(e.rating)); continue; }
    check(typeof e.eventId==='string' && /^[a-zA-Z0-9:-]{1,120}$/.test(e.eventId) && !used.has(e.eventId));
    used.add(e.eventId);
    integer(e.retryCount);
    const legacy=e.eventId.startsWith('v1:');
    if (e.mode === 'spelling') {
      // Corrections stay on the original attempt and never create a self-rating.
      check(!legacy && typeof e.firstAttemptCorrect === 'boolean' && e.rating === null);
      check(!e.firstAttemptCorrect || e.retryCount === 0);
      continue;
    }
    if (legacy) {
      const prefix=['v1',e.id,e.mode,e.rating,e.at,''].join(':');
      const suffix=e.eventId.slice(prefix.length);
      check(p.items[e.id].legacy && e.eventId.startsWith(prefix) &&
        /^[1-9][0-9]*$/.test(suffix) && Number.isSafeInteger(Number(suffix)));
    }
    if (legacy || e.mode==='en-zh') check(e.firstAttemptCorrect===null && ratings.includes(e.rating) && !e.retryCount);
    else {
      check(typeof e.firstAttemptCorrect==='boolean' && (e.rating===null || ratings.includes(e.rating)));
      if (e.firstAttemptCorrect) check(!e.retryCount);
      else check(e.rating===null || (e.retryCount>0 && e.rating!=='known'));
    }
  }
  const progress=old ? migrate(p) : rebuild({...p});
  if (old) {
    for (const [id,r] of Object.entries(progress.items))
      check(r.seen===p.items[id].seen,'旧版历史超出累计计数');
  }
  if (!old) {
    for (const [id, record] of Object.entries(progress.items)) {
      const expected = unscheduled ? {...record, fsrs:null} : record;
      check(same(p.items[id],expected),'进度与答题记录不一致');
    }
  }
  check(allowEmpty || Object.values(progress.items).some(r=>r.seen>0),'不能导入空进度');
  // A newer builtin vocabulary may now include a formerly external word.
  // Validate both records before unifying them. Replay events once in order,
  // preserving original V1 totals, retries and timestamps without mutating input.
  if (aliases.size) {
    const items={...progress.items};
    for (const [from,to] of aliases) {
      items[to] ??= items[from];
      delete items[from];
    }
    const history=progress.history.map(e=>aliases.has(e.id)?{...e,id:aliases.get(e.id)}:e);
    return {progress:rebuild({...progress,items,history}),settings};
  }
  return {progress,settings};
}

// Local replicas share this envelope. Portable V1/V2 JSON remains independent
// of local revisions, so importing a file cannot advance the device counter.
function validateHead(head) {
  integer(head.revision);
  check(head.revision > 0, '存档修订号无效');
  check(typeof head.commitId === 'string' && /^[a-f0-9]{32}$/.test(head.commitId),
    '存档提交标识无效');
}

function validateArchive(record, ids) {
  fields(record, 'archiveVersion revision commitId parentId savedAt progress settings');
  check(record.archiveVersion === 1, '不支持的本地存档版本');
  validateHead(record);
  if (record.revision === 1) {
    check(record.parentId === null);
  } else {
    validateHead({revision: record.revision - 1, commitId: record.parentId});
    check(record.parentId !== record.commitId);
  }
  date(record.savedAt);
  validateSettings(record.settings);
  check(record.progress?.schemaVersion === 2 && !Object.hasOwn(record.progress, 'progress'));
  // Normalize all replicas identically in memory. The next regular save writes
  // the derived plans without inventing a new commit during startup.
  const {progress} = decode(record.progress, ids, true);
  if (Object.keys(record.progress.items).some(id=>!Object.hasOwn(progress.items,id)) ||
      (Object.values(record.progress.items).every(r => r.fsrs === null) &&
       Object.values(progress.items).some(r => r.fsrs !== null))) record.progress = progress;
  return record;
}

// Call once per logical save. Send the same commit to every replica.
function createArchive(progress, settings, ids, previous = null) {
  if (previous !== null) validateHead(previous);
  const revision = previous === null ? 1 : previous.revision + 1;
  integer(revision);
  const snapshot = typeof structuredClone === 'function'
    ? structuredClone({progress, settings})
    : JSON.parse(JSON.stringify({progress, settings}));
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const commitId = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return validateArchive({
    archiveVersion: 1, revision, commitId,
    parentId: previous?.commitId ?? null,
    savedAt: now(), progress: snapshot.progress, settings: snapshot.settings
  }, ids);
}

function sameArchive(a, b) {
  return a.commitId === b.commitId && same(a, b);
}

export { freshProgress, rebuild, decode, validateSettings, createArchive, validateArchive, sameArchive };
