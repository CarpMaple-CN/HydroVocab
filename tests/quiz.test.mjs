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

test('wrong, retry twice, no shortcut, no extra penalty',()=>{
  const c={itemId:id,selected:null,options:[{correct:false},{correct:true}]};
  const p=freshProgress();
  p.history.push(attempt(id,'zh-en',true,'known'),attempt(id,'zh-en',true,'known'));
  select(c,0);
  p.history.push(c.event);
  assert.equal(rebuild(p).items[id].mastery.zhToEn,1);
  assert.equal(canRate(c,'zh-en','known'),false);
  assert.equal(select(c,1),false);
  retry(c);
  select(c,c.options.findIndex(x=>!x.correct));
  retry(c);
  select(c,c.options.findIndex(x=>x.correct));
  assert.equal(canRate(c,'zh-en','known'),false);
  assert.equal(canRate(c,'zh-en','fuzzy'),true);
  c.event.rating='fuzzy';
  const r=decode(rebuild(p),ids).progress.items[id];
  assert.equal(r.mastery.zhToEn,1);
  assert.equal(r.objective.zhToEn.incorrect,1);
  assert.equal(r.objective.zhToEn.attempts,3);
});
test('174 items, each has four distinct options',()=>{
  const {items}=JSON.parse(readFileSync(new URL('../data/vocabulary.json',import.meta.url)));
  const map=new Map(items.map(i=>[i.id,i]));
  assert.equal(map.size,174);
  for(const item of items){
    const {options}=choices(items,map,item);
    assert.equal(new Set(options.map(o=>o.text)).size,4);
    assert.equal(options.filter(o=>o.correct).length,1);
  }
});
