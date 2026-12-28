import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import worker,{setup,issue} from '../class-sync/worker.mjs';
import {freshProgress,rebuild} from '../assets/js/schema.js';
import {attempt} from '../assets/js/quiz.js';

async function classroom(){
  const db=new DatabaseSync(':memory:');
  const DB={prepare(q){
    const statement=db.prepare(q);
    return {run:()=>statement.run(),bind:(...args)=>({
      run:()=>statement.run(...args),first:()=>statement.get(...args)
    })};
  }};
  await setup(DB);
  async function call(path,token,body,expected=200){
    const recovery=path==='/join'?Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex'):null;
    if(recovery) body={recovery};
    const method=path==='/archive'?(body?'PUT':'GET'):path==='/session'?'DELETE':'POST';
    const response=await worker.fetch(new Request('https://example.org'+path,{
      method,headers:{Authorization:'Bearer '+token,Origin:'https://localhost','Content-Type':'application/json'},
      body:body?JSON.stringify(body):undefined
    }),{DB});
    assert.equal(response.status,expected,path);
    assert.equal(response.headers.get('Cache-Control'),'no-store');
    const result=await response.json();
    if(recovery) result.recovery=recovery;
    return result;
  }
  return {db,DB,call,join:async()=>call('/join',await issue(DB))};
}
function doc(){
  const progress=freshProgress();
  progress.history.push(attempt('hv-001','en-zh',null,'known'));
  return {app:'HydroVocab',schemaVersion:2,exportedAt:new Date().toISOString(),
    progress:rebuild(progress),settings:{dailyGoal:30,wrongBoost:false}};
}
test('100 independent students, no cross-account reads or writes',async()=>{
  const {call,join,db}=await classroom();
  const students=await Promise.all(Array.from({length:100},join));
  assert.equal(new Set(students.map(s=>s.id)).size,100);
  const docs=students.map(doc);
  for(const [i,s] of students.entries()){
    await call('/archive',s.token,{id:s.id,revision:0,archive:docs[i]});
    await call('/archive',s.token,{id:students[(i+1)%100].id,revision:1,archive:docs[i]},403);
    assert.deepEqual((await call('/archive',s.token)).archive.progress,docs[i].progress);
  }
  db.close();
});
test('one-use invitation, recovery on second device, logout and expiry',async()=>{
  const {db,DB,call}=await classroom();
  const invite=await issue(DB);
  const a=await call('/join',invite);
  await call('/join',invite,null,401);
  await call('/recover',invite,null,401);
  const b=await call('/recover',a.recovery);
  assert.equal(a.id,b.id);
  assert.notEqual(a.token,b.token);
  await call('/session',a.token);
  await call('/archive',a.token,null,401);
  await call('/archive',b.token);
  db.exec('UPDATE devices SET expires=0');
  await call('/archive',b.token,null,401);
  db.close();
});
test('one concurrent writer wins, merge preserves both events and refuses invalid backup',async()=>{
  const {join,call,db}=await classroom();
  const a=await join(),b=await call('/recover',a.recovery);
  const left=doc(),right=doc();
  const put=(who,archive,revision,expected)=>call('/archive',who.token,{id:a.id,revision,archive},expected);
  const result=await Promise.allSettled([put(a,left,0),put(b,right,0)]);
  assert.equal(result.find(r=>r.status==='rejected')?.reason.actual,409);
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
  const other=result[0].status==='fulfilled'?right:left;
  await put(b,other,0,409);
  await put(b,other,1);
  await put(a,left,2);
  await put(a,{...left,token:'forbidden'},3,422);
  const saved=await call('/archive',b.token);
  assert.equal(saved.revision,3);
  assert.equal(saved.archive.progress.history.length,2);
  db.close();
});
