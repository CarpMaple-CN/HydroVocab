import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash, generateKeyPairSync, sign, constants} from 'node:crypto';
import {createUpdater, mergeVocabulary} from '../assets/js/updater.js';

const data = JSON.parse(readFileSync(new URL('../data/vocabulary.json', import.meta.url)));
const keys = generateKeyPairSync('rsa', {modulusLength:2048});
const publicKey = keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
const digest = b => createHash('sha256').update(b).digest('hex');
const first = data.items[0];
const patch = {meta:{total:2}, sections:data.sections,
  items:[{...first,zh:'测试释义'}, {...first,id:'hv-999999',en:'test entry'}]};

// No external traffic or production credentials. Mock the native staging boundary.
function setup(min='2.0.0') {
  const files = {'vocabulary.json':Buffer.from(JSON.stringify(patch)),
    'web-update.zip':Buffer.from('mock native payload')};
  files['version.json'] = Buffer.from(JSON.stringify({
    format:1,appId:'com.hydrovocab.app',apkVersion:'3.0.0',minApkVersion:min,
    webVersion:'1.2.0',vocabVersion:'2',apkUrls:['https://example.org/app.apk'],
    vocabSha256:digest(files['vocabulary.json']),webSha256:digest(files['web-update.zip'])
  }));
  files['version.sig'] = Buffer.from(sign('sha256',files['version.json'],{
    key:keys.privateKey,padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:32
  }).toString('base64'));
  const log = [];
  const updater = createUpdater(data,{publicKey,vocabVersion:'1',webVersion:'1.1.0',
    native:{android:true,appInfo:async()=>({version:'2.0.0'})},
    network:{first:work=>work(async name=>files[name])},
    cache:{read:async()=>null,save:async value=>log.push(value.version)},
    stageWeb:async()=>log.push('stage')});
  return {files,log,updater};
}

test('signed update preserves omitted IDs and adds one word',async()=>{
  const {updater,log}=setup();
  assert.equal((await updater.check()).state,'web-staged');
  assert.deepEqual(log,['2','stage']);
  const items=updater.current().items;
  assert.equal(items.length,175);
  assert.equal(items.find(w=>w.id===first.id).zh,'测试释义');
  assert.deepEqual(items.find(w=>w.id===data.items[1].id),data.items[1]);
});
test('reject repurposed IDs',()=>{
  assert.throws(()=>mergeVocabulary(data,{...patch,items:[{...first,en:'changed'},patch.items[1]]}),
    {code:'ID_REUSED'});
});
test('modified manifest fails verification',async()=>{
  const {updater,files,log}=setup();
  files['version.json']=Buffer.concat([files['version.json'],Buffer.from(' ')]);
  assert.equal((await updater.check()).reason,'SIGNATURE');
  assert.deepEqual(log,[]);
});
test('damaged resources cannot be saved or staged',async()=>{
  const {updater,files,log}=setup();
  files['vocabulary.json'][0]^=1;
  files['web-update.zip'][0]^=1;
  assert.deepEqual((await updater.check()).errors,['HASH','HASH']);
  assert.deepEqual(log,[]);
});
test('minimum APK version takes precedence',async()=>{
  const {updater,log}=setup('2.1.0');
  assert.equal((await updater.check()).state,'apk-required');
  assert.deepEqual(log,[]);
});
