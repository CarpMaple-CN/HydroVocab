import { CONFIG, normalizeHttpsBase } from './config.js';
import { createNetwork, decodeText } from './network.js';
import { createNativeBridge } from './native.js';
import { decode } from './schema.js';
import { merge, bookPreferences } from './storage.js';

const configKey='hydrovocab.github.config.v1';
const messages={
  CONFIG:'请检查用户名、仓库、分支、JSON 路径及 HTTPS 接口地址',
  INVALID_TOKEN:'请输入有效的 Fine-grained PAT',
  CREDENTIAL:'无法访问设备安全存储，请重新输入 Token',
  UNTRUSTED_API:'该代理将接收 Token 和存档，请先确认完整的 HTTPS 地址',
  PUBLIC:'只允许同步到指定的私有仓库',
  REPO:'404：仓库不存在或 Token 无权访问',
  BRANCH:'404：分支不存在或无权访问，请先初始化仓库和分支',
  FILE:'404：云端存档不存在，可先推送创建',
  AUTH:'401：Token 无效或已过期',
  FORBIDDEN:'403：权限不足或请求受到限流',
  CONFLICT:'云端记录已变化，请重新拉取并核对后再推送',
  REJECTED:'422：写入被拒绝，请检查分支规则或重新拉取',
  TIMEOUT:'云端同步超过 8 秒，请重新检查云端状态',
  NETWORK:'连接失败，请检查网络或 API 地址',
  INVALID:'云端文件不是有效的 HydroVocab 存档，已停止同步',
  LOCAL:'本地进度为空或校验失败，未推送',
  BUSY:'已有同步任务正在运行',
  TOO_LARGE:'存档超过本机导入上限',
  STRATEGY:'请选择合并、以云端为准或保留本地'
};
function error(code) {
  return Object.assign(new Error(messages[code]),{code});
}
function check(ok,code='INVALID') {
  if (!ok) throw error(code);
}

// Whitelist fields: neither PAT nor proxy approval is part of the saved profile.
function githubConfig(input={}) {
  try {
    const field=k=>(input[k] ?? CONFIG.github[k]).trim();
    const owner=field('owner'), repository=field('repository');
    const branch=field('branch'), file=field('file');
    const apiBaseUrl=normalizeHttpsBase(field('apiBaseUrl'));
    const validPath=v=>v.length<=512 && !v.includes('..') &&
      v.split('/').every(s=>/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(s) && !s.endsWith('.') && !s.endsWith('.lock'));
    check(/^[a-z0-9][a-z0-9-]{0,38}$/i.test(owner) &&
      /^[a-z0-9_-][a-z0-9_.-]{0,99}$/i.test(repository) &&
      validPath(branch) && !branch.startsWith('-') && validPath(file) && /\.json$/i.test(file),'CONFIG');
    return {owner,repository,branch,file,apiBaseUrl};
  } catch { throw error('CONFIG'); }
}

function encodeArchive(data) {
  const bytes=new TextEncoder().encode(JSON.stringify(data));
  check(bytes.length<=CONFIG.storage.importLimitBytes,'TOO_LARGE');
  const chunks=[];
  for (let i=0;i<bytes.length;i+=16384) chunks.push(String.fromCharCode(...bytes.subarray(i,i+16384)));
  return btoa(chunks.join(''));
}
function parseArchive(blob,ids) {
  try {
    check(blob.encoding==='base64' && typeof blob.content==='string');
    const raw=atob(blob.content);
    check(raw.length<=CONFIG.storage.importLimitBytes && raw.length===blob.size);
    const json=JSON.parse(decodeText(Uint8Array.from(raw,c=>c.charCodeAt(0))));
    if(!Object.hasOwn(json,'bookPreferences'))return decode(json,ids);
    const {bookPreferences:prefs,...archive}=json;
    check(archive.schemaVersion===2 && archive.app==='HydroVocab');
    return {...decode(archive,ids),bookPreferences:bookPreferences(prefs)};
  } catch { throw error('INVALID'); }
}
function snapshot(local,ids,allowEmpty=false) {
  try {
    const {progress,settings}=local;
    const data=JSON.parse(JSON.stringify({app:'HydroVocab',schemaVersion:2,
      exportedAt:new Date().toISOString(),progress,settings}));
    check(data.settings);
    data.progress=decode(data,ids,allowEmpty).progress;
    if(local.bookPreferences!=null)data.bookPreferences=bookPreferences(local.bookPreferences);
    return data;
  } catch { throw error('LOCAL'); }
}

// The caller applies a pull only after confirmation via the normal snapshot/save path.
// Read local state at confirmation time so answers entered during the GET survive.
function resolvePull(local,remote,strategy,ids) {
  const here=snapshot(local,ids,true);
  const result=(progress,settings,prefs)=>prefs?{progress,settings,bookPreferences:bookPreferences(prefs)}:{progress,settings};
  if (strategy==='local') return result(here.progress,here.settings,here.bookPreferences);
  const cloud=decode(remote.progress,ids).progress;
  if (strategy==='cloud') {
    const data=snapshot({progress:cloud,settings:remote.settings ?? here.settings},ids);
    return result(data.progress,data.settings,remote.bookPreferences??here.bookPreferences);
  }
  check(strategy==='merge','STRATEGY');
  const newer=Date.parse(cloud.updatedAt)>Date.parse(here.progress.updatedAt);
  const progress=merge(here.progress,cloud);
  if (newer) progress.updatedAt=cloud.updatedAt;
  const prefs=newestBookPreferences(here.bookPreferences,remote.bookPreferences);
  return result(progress,here.settings,prefs);
}

function newestBookPreferences(local,cloud) {
  if (!cloud) return local;
  if (!local || Date.parse(cloud.updatedAt)>Date.parse(local.updatedAt)) return cloud;
  return local;
}

// Only the primary profile can reuse the existing single Android PAT slot.
function createPersonalSync(resolver,options) {
  if (resolver.scope!=='hydrovocab.v22.personal.1' ||
      typeof resolver.ids?.resolveWordKey!=='function') throw error('CONFIG');
  return createGithubSync(resolver.ids,options);
}

function createGithubSync(ids,{network=createNetwork(),native=createNativeBridge(),
  storage=()=>globalThis.localStorage}={}) {
  let sessionToken='', busy=false;
  function readConfig() {
    try { return githubConfig(JSON.parse(storage().getItem(configKey))); }
    catch {
      const {owner,repository,file,branch,apiBaseUrl}=CONFIG.github;
      return {owner,repository,file,branch,apiBaseUrl};
    }
  }
  function saveConfig(input) {
    const profile=githubConfig(input);
    storage().setItem(configKey,JSON.stringify(profile));
    return profile;
  }
  async function setToken(value) {
    const token=typeof value==='string' ? value.trim() : '';
    check(/^[!-~]{1,4096}$/.test(token),'INVALID_TOKEN');
    if (native.secureAvailable) {
      try { await native.setToken(token); }
      catch { throw error('CREDENTIAL'); }
      sessionToken='';
      return 'device';
    }
    sessionToken=token;
    return 'session';
  }
  async function clearToken() {
    sessionToken='';
    if (native.secureAvailable) {
      try { await native.removeToken(); } catch { throw error('CREDENTIAL'); }
    }
  }

  async function run(action,input,local,options={}) {
    check(!busy,'BUSY');
    const profile=githubConfig(input);
    const {owner,repository,branch,file,apiBaseUrl}=profile;
    const approvedBase=options.approvedBase;
    check(apiBaseUrl===CONFIG.github.apiBaseUrl || approvedBase===apiBaseUrl,'UNTRUSTED_API');
    const expected=options.expectedSha;
    const root='/repos/'+owner+'/'+repository;
    const path=root+'/contents/'+file.split('/').map(encodeURIComponent).join('/');
    const controller=new AbortController();
    const signal=controller.signal;
    let timer;
    async function execute() {
      const data=action==='push' ? snapshot(local,ids) : null;
      let token=sessionToken;
      if (native.secureAvailable) {
        try { token=await native.getToken(); } catch { throw error('CREDENTIAL'); }
      }
      check(typeof token==='string' && /^[!-~]{1,4096}$/.test(token),'INVALID_TOKEN');
      const request=async (url,missing,extra={})=>{
        check(!signal.aborted,'TIMEOUT');
        try {
          const response=await network.github(url,{token,apiBaseUrl,approvedBase,signal,...extra});
          check(response.status===200 || response.status===201);
          return response.data;
        } catch (e) {
          if (signal.aborted || e.code==='TIMEOUT') throw error('TIMEOUT');
          const status={401:'AUTH',403:'FORBIDDEN',404:missing,409:'CONFLICT',422:'REJECTED',429:'FORBIDDEN'};
          throw error(status[e.status] || (e.code==='TOO_LARGE'?'TOO_LARGE':'NETWORK'));
        }
      };
      const repo=await request(root,'REPO');
      check(repo?.private===true && repo.full_name?.toLowerCase()===(owner+'/'+repository).toLowerCase(),'PUBLIC');
      let fileData=null;
      try {
        fileData=await request(path+'?ref='+encodeURIComponent(branch),'FILE',{objectFormat:true});
        check(fileData?.type==='file' && fileData.path===file && /^[a-f0-9]{40}$/.test(fileData.sha));
      } catch (e) {
        if (e.code!=='FILE') throw e;
        // A missing branch or invisible repository is not a first-time file.
        const ref=await request(root+'/branches/'+branch.split('/').map(encodeURIComponent).join('/'),'BRANCH');
        check(ref?.name===branch,'BRANCH');
        if (action==='pull') throw e;
      }
      const sha=fileData?.sha ?? null;
      if (action==='test') return {exists:!!sha,sha,branch,file};
      if (expected!==undefined) check(expected===sha,'CONFLICT');
      let remote;
      if (fileData) {
        check(Number.isSafeInteger(fileData.size) && fileData.size>0);
        check(fileData.size<=CONFIG.storage.importLimitBytes,'TOO_LARGE');
        // Large Contents responses omit the body. Fetch the immutable blob by SHA.
        const blob=fileData.encoding==='none' ? await request(root+'/git/blobs/'+sha,'FILE') : fileData;
        check(blob?.sha===sha && blob.size===fileData.size);
        remote=parseArchive(blob,ids);
      }
      if (action==='pull') return {...remote,sha};
      // Without explicit approval of this exact revision, refuse a push that
      // would discard cloud events, completed corrections or legacy totals.
      if (remote && expected===undefined) {
        let combined;
        try { combined=merge(data.progress,remote.progress); } catch { throw error('CONFLICT'); }
        const events=new Map(data.progress.history.map(e=>[e.eventId,e]));
        check(combined.history.every(e=>events.get(e.eventId)===e),'CONFLICT');
        for (const [id,r] of Object.entries(combined.items)) {
          if (r.legacy) check(r.legacy===data.progress.items[id]?.legacy,'CONFLICT');
        }
      }
      if(remote?.bookPreferences && (expected===undefined || !data.bookPreferences)){
        data.bookPreferences=newestBookPreferences(data.bookPreferences,remote.bookPreferences);
      }
      const body={message:'HydroVocab backup '+data.exportedAt,branch,content:encodeArchive(data)};
      if (sha) body.sha=sha;
      const saved=await request(path,'FILE',{method:'PUT',body});
      check(/^[a-f0-9]{40}$/.test(saved?.content?.sha));
      return {sha:saved.content.sha,updatedAt:data.progress.updatedAt};
    }
    busy=true;
    try {
      return await Promise.race([execute(),new Promise((_,reject)=>{
        timer=setTimeout(()=>{controller.abort();reject(error('TIMEOUT'));},CONFIG.github.timeoutMs);
      })]);
    } finally {
      clearTimeout(timer);
      controller.abort();
      busy=false;
    }
  }
  return Object.freeze({readConfig,saveConfig,setToken,clearToken,
    test:(profile,options)=>run('test',profile,null,options),
    pull:(profile,options)=>run('pull',profile,null,options),
    push:(profile,local,options)=>run('push',profile,local,options),
    resolve:(local,remote,strategy)=>resolvePull(local,remote,strategy,ids)});
}

export { createGithubSync, githubConfig, createPersonalSync };
