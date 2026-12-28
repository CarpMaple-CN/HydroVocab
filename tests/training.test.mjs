import test from 'node:test';
import assert from 'node:assert/strict';
import {createRadioPlayer} from '../assets/js/radioPlayer.js';
import {createPaper} from '../assets/js/printExport.js';
import {createClozeMode,renderClozeDetails} from '../assets/js/clozeMode.js';
import {parseVocab,exportVocab} from '../assets/js/vocabImporter.js';

const rows=[{wordKey:'flow',en:'flow',zh:'流动',example:'It flows.',tags:['high_frequency']},
  {wordKey:'rain',en:'rain',zh:'雨',tags:[]}];

function device(){
  const store=new Map([['hydrovocab.progress.v2','untouched']]);
  const handlers={},calls=[],messages=[];
  const host={navigator:{mediaSession:{setActionHandler:(k,v)=>handlers[k]=v}},
    localStorage:{setItem:(k,v)=>store.set(k,v),getItem:k=>store.get(k)}};
  const audio={speakOffline:async text=>{calls.push(text);return 'done';},stop(){}};
  function player(scope='A'){
    return createRadioPlayer({host,audio,scope,notify:m=>messages.push(m)});
  }
  return {player,calls,store,handlers,messages};
}

test('empty range invalidates the old lock-screen queue without erasing resume data',()=>{
  const {player,calls,handlers,store}=device();
  const radio=player();
  radio.load({bookId:'demo',rows});
  radio.next();
  const saved=radio.checkpoint();
  assert.equal(radio.load({bookId:'demo',rows,range:'filtered',filtered:[]}),false);
  handlers.play();
  assert.equal(calls.length,0);
  assert.equal(radio.snapshot().total,0);
  radio.destroy();
  assert.deepEqual(radio.checkpoint(),saved);
  assert.equal(store.get('hydrovocab.progress.v2'),'untouched');
  assert.equal(player('B').checkpoint(),null);
});

test('60 minute repeat stops at the deadline and never writes progress',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const {player,calls,store,messages}=device();
  const radio=player();
  radio.load({bookId:'demo',rows,settings:{english:1,chinese:0,order:'repeat',minutes:60,interval:10}});
  radio.play();
  for(let i=0;i<360;i++){
    await Promise.resolve();
    t.mock.timers.tick(10000);
  }
  assert.equal(calls.length,360);
  assert.equal(radio.snapshot().playing,false);
  assert.equal(radio.snapshot().deadline,0);
  assert.equal(messages.at(-1),'定时播放已结束');
  assert.deepEqual([...store.keys()],['hydrovocab.progress.v2','A.radio.v1']);
  radio.destroy();
});

test('late voice completion cannot advance a paused or replaced queue',async()=>{
  let complete;
  const radio=createRadioPlayer({scope:'x',host:{},audio:{stop(){},
    speakOffline:()=>new Promise(resolve=>{complete=resolve;})}});
  radio.load({bookId:'demo',rows});
  radio.play();
  const stale=complete;
  radio.next();
  stale('done');
  await Promise.resolve();
  assert.equal(radio.snapshot().step,0);
  radio.pause();
  complete('done');
  await Promise.resolve();
  assert.equal(radio.snapshot().playing,false);
  radio.destroy();
});

test('paper scopes, answer separation and literal HTML escaping',()=>{
  const lookup=k=>k==='rain'?{objective:{spelling:{incorrect:1}}}:null;
  const p=createPaper({rows,lookup,range:'wrong',answers:true,mode:'zhEn'});
  assert.equal(p.total,1);
  assert.ok(p.html.indexOf('rain')>p.html.indexOf('参考答案'));
  assert.equal(createPaper({rows,lookup,range:'core'}).total,1);
  assert.throws(()=>createPaper({rows,filtered:[]}),/没有词条/);
  const study=createPaper({rows,bookName:'<img>',answers:true,mode:'study'});
  assert.ok(study.html.includes('&lt;img&gt;'));
  assert.ok(!study.html.includes('参考答案'));
});

test('imported examples round-trip, cloze checks each form and falls back once',()=>{
  const source=[{...rows[0],example:'Overflow flows and flowed.',rareMeanings:['<b>']}];
  const {items}=parseVocab(JSON.stringify(source),'json');
  const restored=parseVocab(exportVocab({id:'custom-test',name:'test',items}),'json');
  assert.deepEqual(restored.items,items);
  assert.ok(renderClozeDetails(items[0]).includes('&lt;b&gt;'));
  const quiz=createClozeMode(items);
  assert.equal(quiz.current().card.prompt,'Overflow ________ and ________.');
  assert.equal(quiz.submit(['flows','flowed']).right,true);
  let n=0;
  assert.equal(createClozeMode([rows[1]],{onFallback:()=>n++}),null);
  assert.equal(n,1);
});
