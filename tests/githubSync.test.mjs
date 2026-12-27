import test from 'node:test';
import assert from 'node:assert/strict';
import {createGithubSync} from '../assets/js/githubSync.js';
import {createNetwork} from '../assets/js/network.js';
import {freshProgress,rebuild} from '../assets/js/schema.js';
import {attempt} from '../assets/js/quiz.js';

const profile={owner:'learner',repository:'backup',file:'存档/进度.json'};
const credential='fake-token-for-offline-tests';
const json=(data,status=200)=>Response.json(data,{status});
function study(rating='known'){
  const progress=freshProgress();
  progress.history.push(attempt('hv-001','en-zh',null,rating));
  return {progress:rebuild(progress),settings:{dailyGoal:30,wrongBoost:false}};
}

// Simulate Contents and immutable blobs without using a real repository.
async function fixture(){
  const state={requests:[],writes:[],private:true,branch:true};
  const network=createNetwork({},async(url,init)=>{
    state.requests.push({url,init});
    if(state.error) return json({},state.error);
    const path=decodeURIComponent(new URL(url).pathname);
    if(path==='/repos/learner/backup') return json({private:state.private,full_name:'learner/backup'});
    if(path.endsWith('/branches/main')) return state.branch?json({name:'main'}):json({},404);
    if(path.endsWith('/git/blobs/'+state.file?.sha)) return json(state.file);
    if(path!=='/repos/learner/backup/contents/'+profile.file) return json({},400);
    if(init.method==='GET'){
      if(!state.file) return json({},404);
      return json(state.large?{...state.file,encoding:'none',content:''}:state.file);
    }
    const body=JSON.parse(init.body);
    state.writes.push(body);
    if(state.race || body.sha!==state.file?.sha) return json({},409);
    const sha=String(state.writes.length).padStart(40,'0');
    state.file={type:'file',path:profile.file,encoding:'base64',sha,
      content:body.content,size:Buffer.from(body.content,'base64').length};
    return json({content:{sha}},body.sha?200:201);
  });
  const sync=createGithubSync(new Set(['hv-001']),{network,native:{},
    storage:()=>({setItem:(_,value)=>{state.config=value;}})});
  await sync.setToken(credential);
  return {sync,state};
}

test('create, pull by blob, update with SHA, keep credentials out of backups',async()=>{
  const {sync,state}=await fixture();
  sync.saveConfig({...profile,token:credential});
  assert.ok(!state.config.includes(credential));
  assert.equal((await sync.test(profile)).exists,false);
  const here=study();
  const {sha}=await sync.push(profile,{...here,token:credential});
  const body=state.writes[0];
  assert.equal(body.sha,undefined);
  assert.equal(body.branch,'main');
  const text=Buffer.from(body.content,'base64').toString('utf8');
  assert.ok(!text.includes(credential));
  assert.ok(body.message.includes(JSON.parse(text).exportedAt));
  state.large=true;
  const pulled=await sync.pull(profile);
  assert.deepEqual(pulled.progress,here.progress);
  assert.ok(state.requests.some(r=>r.url.endsWith('/git/blobs/'+sha)));
  await sync.push(profile,here);
  assert.equal(state.writes[1].sha,sha);
  assert.ok(state.requests.every(r=>r.init.headers.Authorization==='Bearer '+credential &&
    r.url.startsWith('https://api.github.com/') && r.init.redirect==='error'));
});

test('independent devices merge once, stale overwrite and concurrent PUT stop',async()=>{
  const {sync,state}=await fixture();
  const cloud=study(),here=study('fuzzy'),before=structuredClone(here);
  await sync.push(profile,cloud);
  const remote=await sync.pull(profile);
  await assert.rejects(sync.push(profile,here),{code:'CONFLICT'});
  assert.equal(state.writes.length,1);
  assert.deepEqual(sync.resolve(here,remote,'local'),here);
  assert.deepEqual(sync.resolve(here,remote,'cloud'),cloud);
  const both=sync.resolve(here,remote,'merge');
  assert.equal(both.progress.history.length,2);
  assert.equal(sync.resolve(both,remote,'merge').progress.history.length,2);
  await sync.push(profile,both);
  await assert.rejects(sync.push(profile,here,{expectedSha:remote.sha}),{code:'CONFLICT'});
  assert.equal(state.writes.length,2);
  state.race=true;
  await assert.rejects(sync.push(profile,both),{code:'CONFLICT'});
  assert.deepEqual(here,before);
});

test('separate authentication, permissions, branch, repo, missing file and malformed data',async()=>{
  const {sync,state}=await fixture();
  for(const [status,code] of [[401,'AUTH'],[403,'FORBIDDEN'],[404,'REPO']]){
    state.error=status;
    await assert.rejects(sync.test(profile),{code});
  }
  state.error=0;
  state.private=false;
  await assert.rejects(sync.push(profile,study()),{code:'PUBLIC'});
  state.private=true;
  state.branch=false;
  await assert.rejects(sync.push(profile,study()),{code:'BRANCH'});
  state.branch=true;
  await assert.rejects(sync.pull(profile),{code:'FILE'});
  assert.equal(state.writes.length,0);
  await sync.push(profile,study());
  state.file.content='!!!!';
  await assert.rejects(sync.pull(profile),{code:'INVALID'});
  await assert.rejects(sync.push(profile,study()),{code:'INVALID'});
  assert.equal(state.writes.length,1);
});

test('reject unapproved proxy before sending any request and prevent double submission',async()=>{
  const {sync,state}=await fixture();
  const apiBaseUrl='https://proxy.example/api';
  await assert.rejects(sync.test({...profile,apiBaseUrl},{approvedBase:'https://proxy.example'}),{code:'UNTRUSTED_API'});
  assert.equal(state.requests.length,0);
  const pending=sync.test(profile);
  await assert.rejects(sync.test(profile),{code:'BUSY'});
  await pending;
  await sync.clearToken();
  await assert.rejects(sync.test(profile),{code:'INVALID_TOKEN'});
});

