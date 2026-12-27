import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decode, rebuild, freshProgress } from '../assets/js/schema.js';
import { createStorage, merge, PROGRESS_KEY } from '../assets/js/storage.js';
import { attempt, select, retry, canRate, choices } from '../assets/js/quiz.js';
import { metrics } from '../assets/js/statistics.js';

const id='hv-001', ids=new Set([id]);
const old=JSON.parse(readFileSync(new URL('./fixtures/v1.json',import.meta.url)));
const prefs={dailyGoal:30,wrongBoost:false};

function memory(){
  const data=new Map([['hydrovocab.progress.v1',JSON.stringify(old)],['hydrovocab.settings.v1',JSON.stringify(prefs)]]);
  const db={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)};
  return {data,db,store:createStorage(ids,()=>db)};
}
test('migrate once, keep raw bytes and settings, rotate three snapshots',()=>{
  const {data,store}=memory();
  const {progress,settings}=store.load();
  assert.deepEqual(settings,prefs);
  assert.equal(data.get('hydrovocab.progress.v1'),JSON.stringify(old));
  assert.deepEqual(store.load().progress,progress);
  for(let i=0;i<5;i++){
    progress.history.push(attempt(id,'en-zh',null,'known'));
    store.save(rebuild(progress),settings,true);
  }
  assert.deepEqual(store.snapshots().map(s=>s.progress.history.length),[6,5,4]);
  const snapshot=store.snapshots()[0];
  store.save(snapshot.progress,snapshot.settings,true);
  assert.deepEqual(store.load().progress,snapshot.progress);
});
test('quota failure or stale writer cannot clear existing progress',()=>{
  const {store,db,data}=memory();
  store.load();
  const saved=data.get(PROGRESS_KEY);
  db.setItem=()=>{throw Error('quota')};
  assert.throws(()=>store.save(freshProgress(),prefs,true));
  assert.equal(data.get(PROGRESS_KEY),saved);
  data.set(PROGRESS_KEY,'broken');
  assert.ok(store.load().error);
  assert.throws(()=>store.save(freshProgress(),prefs));
  assert.equal(data.get(PROGRESS_KEY),'broken');
});
test('merge independent events, completed retries and duplicates',()=>{
  const a=decode(old,ids).progress;
  a.history.push(attempt(id,'zh-en',false));
  rebuild(a);
  const b=structuredClone(a);
  Object.assign(b.history.at(-1),{rating:'fuzzy',retryCount:1});
  b.history.push(attempt(id,'en-zh',null,'known'));
  rebuild(b);
  assert.deepEqual(merge(merge(a,b),b).items,b.items);
});
