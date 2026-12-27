import test from 'node:test';
import assert from 'node:assert/strict';
import {createNetwork,decodeText} from '../assets/js/network.js';
import {createGithubSync} from '../assets/js/githubSync.js';
const sources={customBaseUrl:'https://mirror.example/hv',owner:'learner',repository:'HydroVocab'};
const hosts=['mirror.example','fastly.jsdelivr.net','testingcf.jsdelivr.net','raw.githubusercontent.com'];
const read=async get=>JSON.parse(decodeText(await get('version.json')));

test('bad data, HTTP failure and over-limit response fall through in order',async()=>{
  const calls=[];
  const network=createNetwork(sources,async(url,init)=>{
    calls.push({url,init});
    switch(calls.length){
      case 1:return new Response('invalid');
      case 2:return new Response('',{status:503});
      case 3:return new Response('x'.repeat(65537));
      default:return Response.json({format:1});
    }
  });
  assert.deepEqual(await network.first(read),{format:1});
  assert.deepEqual(calls.map(c=>new URL(c.url).hostname),hosts);
  assert.ok(calls.every(c=>!c.init.headers && c.init.credentials==='omit'));
});

test('offline and anonymous diagnostics never send tokens',async()=>{
  const calls=[];
  const network=createNetwork(sources,async(url,init)=>{
    calls.push(init);
    if(url.endsWith('/rate_limit')) return Response.json({resources:{}});
    throw new TypeError('offline');
  });
  await assert.rejects(network.first(read),e=>e.code==='OFFLINE' && e.errors.length===4);
  const result=await network.diagnose(read);
  assert.deepEqual(result.map(r=>r.ok),[false,false,false,false,true]);
  assert.ok(result.every(r=>Number.isInteger(r.ms)&&r.ms>=0));
  assert.ok(calls.every(c=>!c.headers));
  await assert.rejects(createNetwork({customBaseUrl:"",owner:""},async()=>{throw Error()}).first(read),{code:'NO_SOURCE'});
});

test('approved API uses only exact proxy, never a CDN',async()=>{
  const urls=[];
  const network=createNetwork(sources,async(url,init)=>{
    urls.push(url);
    assert.equal(init.headers.Authorization,'Bearer test-only');
    assert.equal(init.redirect,'error');
    return Response.json({private:true});
  });
  const apiBaseUrl='https://proxy.example/api';
  const path='/repos/learner/backup';
  const opts={apiBaseUrl,token:'test-only'};
  await assert.rejects(network.github(path,opts),{code:'UNTRUSTED_API'});
  await network.github(path,{...opts,approvedBase:apiBaseUrl});
  assert.deepEqual(urls,[apiBaseUrl+path]);
});

// Use real deadlines, including a response whose headers arrive but body stalls.
test('4s resource and 8s sync timeouts abort independently and permit retry', {timeout:18000},async()=>{
  const started=performance.now();
  let stalled,apiSignal,healthy=false;
  const network=createNetwork(sources,async(url,init)=>{
    const host=new URL(url).hostname;
    if(host===hosts[0]){
      stalled=init.signal;
      return new Response(new ReadableStream({start(controller){
        init.signal.addEventListener('abort',()=>controller.error(Error('cancelled')));
      }}));
    }
    if(host===hosts[1]) return Response.json({format:1});
    if(host!=='api.github.com') throw Error('unexpected mirror');
    if(!healthy){
      apiSignal=init.signal;
      return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(Error('cancelled'))));
    }
    return Response.json({},{status:401});
  });
  const sync=createGithubSync(new Set(),{network,native:{}});
  await sync.setToken('test-only');
  const profile={owner:'learner'};
  await Promise.all([
    network.first(read).then(value=>{
      assert.equal(value.format,1);
      assert.ok(stalled.aborted);
      const ms=performance.now()-started;
      assert.ok(ms>=3900 && ms<7000,String(ms));
    }),
    assert.rejects(sync.test(profile),{code:'TIMEOUT'})
  ]);
  assert.ok(apiSignal.aborted);
  const ms=performance.now()-started;
  assert.ok(ms>=7900 && ms<12000,String(ms));
  healthy=true;
  await assert.rejects(sync.test(profile),{code:'AUTH'});
});

