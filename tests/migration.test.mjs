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

test('V1 truncated history preserves totals and distinct direction evidence',()=>{
  const p=decode(old,ids).progress, r=p.items[id];
  assert.equal(r.seen,6);
  assert.equal(r.selfAssessment.known,4);
  assert.deepEqual(r.legacy,old.items[id]);
  assert.deepEqual(r.mastery,{enToZh:1,zhToEn:1,spelling:0});
  assert.equal(metrics(p).accuracy,'暂无数据');
  assert.deepEqual(merge(p,decode(old,ids).progress),p);
});
test('refuse malformed, empty, inconsistent or unsupported data',()=>{
  const p=decode(old,ids).progress;
  for(const change of [
    x=>x.schemaVersion=3,x=>x.items[id].mastery.enToZh=6,
    x=>x.items[id].objective.zhToEn.correct=9,x=>x.history.push(x.history[0]),
    x=>x.history[0].rating='bad', x=>x.history[0].at=-1,
    x=>x.items[id].constructor={},x=>x.items[id].legacy.seen=-1
  ]) {
    const copy=structuredClone(p);
    change(copy);
    assert.throws(()=>decode(copy,ids));
  }
  assert.throws(()=>decode(freshProgress(),ids));
  assert.throws(()=>decode(old,new Set()));
});
