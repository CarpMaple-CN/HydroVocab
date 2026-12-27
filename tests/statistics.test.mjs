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

test('self ratings do not alter objective accuracy',()=>{
  const p=freshProgress();
  p.history.push(attempt(id,'en-zh',null,'known'),attempt(id,'en-zh',null,'fuzzy'),
    attempt(id,'zh-en',true,'unknown'),attempt(id,'zh-en',false));
  const m=metrics(rebuild(p));
  assert.equal(m.familiarity,'33%');
  assert.equal(m.accuracy,'50%');
  assert.equal(m.attempts,2);
});
test('independent directions and unused spelling',()=>{
  const p=freshProgress();
  for(let i=0;i<8;i++) p.history.push(attempt(id,'en-zh',null,'known'));
  assert.deepEqual(rebuild(p).items[id].mastery,{enToZh:5,zhToEn:0,spelling:0});
});
