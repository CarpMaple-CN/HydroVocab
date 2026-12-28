import { decode } from './schema.js';
import { merge, bookPreferences } from './storage.js';

// Pin the verified service at build time. Never accept an endpoint from a link.
const classOrigin = 'https://hydrovocab-class.hydrovocab-carpmaple.workers.dev';
function createClassPanel({slot,ids,local,replace,notify,otherBusy,profileStore=null}) {
  // Preserve the legacy slot path until the caller opts in to profile storage.
  if(profileStore && (profileStore.scope!=='hydrovocab.v22.class.'+slot ||
      typeof ids.resolveWordKey!=='function'))throw Error('班级档案与存储空间不匹配');
  function readPrefs(){
    const value=profileStore?.preferences();
    return value==null?null:bookPreferences(value);
  }
  function acceptPrefs(remote){
    if(!profileStore || remote===undefined)return;
    const prefs=bookPreferences(remote);
    const current=readPrefs();
    if(!current || prefs.updatedAt>=current.updatedAt)profileStore.savePreferences(prefs);
  }
  const binding='hydrovocab.class.owner.'+slot;
  const codePattern=/^[0-9a-f]{32}$/;
  let session=null, busy=false, timer, status='', pending=false, delay=30000;
  // Only the session is persisted. Recovery codes never enter the vault.
  const cap=globalThis.Capacitor;
  const vault=cap?.isNativePlatform?.() && cap.getPlatform?.()==='android' &&
    cap.isPluginAvailable?.('SecureStorage') ? cap.Plugins?.SecureStorage : null;
  const remember=!!vault && ['get','set','remove'].every(op=>typeof vault[op+'ClassSession']==='function');
  async function credential(op,token){
    let timeout;
    try{
      return await Promise.race([vault[op+'ClassSession']({slot,token}),
        new Promise((_,reject)=>{timeout=setTimeout(reject,5000);})]);
    }catch{throw Object.assign(Error(),{vault:true});}
    finally{clearTimeout(timeout);}
  }
  async function restore(){
    if(!remember || !classOrigin || !localStorage.getItem(binding))return;
    busy=true;
    try{
      const raw=(await credential('get')).token;
      if(!raw)return;
      const saved=JSON.parse(raw);
      if(saved.origin!==classOrigin || saved.id!==localStorage.getItem(binding) ||
        !codePattern.test(saved.id) || !/^[a-f0-9]{64}$/.test(saved.token) ||
        !Number.isSafeInteger(saved.expires) || saved.expires<=Date.now()){
        await credential('remove');
        say('登录已过期或档案不匹配，请使用恢复码');
        return;
      }
      session=saved;
      say('已恢复本机登录，等待核对云端进度');
      schedule(500);
    }catch{say('无法读取本机登录信息，请使用恢复码');}
    finally{busy=false;refresh();}
  }
  const panel=()=>document.getElementById('class-panel');
  const button=(op,label)=>`<button type="button" class="button button-secondary" style="min-height:48px" data-action="class-sync" data-op="${op}">${label}</button>`;
  function render(){
    return `<section class="panel panel-pad" id="class-panel"><h3>班级存档 · 档案 ${slot}</h3>
      <p data-info role="status"></p><div class="modal-actions" data-controls></div>
      <p class="storage-note">恢复码相当于钥匙，请保存在个人密码管理器中。${remember?'本机加密保留登录，使用共享设备请主动退出。':'关闭应用后需重新验证。'}切换档案不会删除原进度。</p></section>`;
  }
  function refresh(){
    const root=panel();
    if(!root)return;
    root.querySelector('[data-info]').textContent=!classOrigin?'班级服务尚未开通，仍可在本机学习。':
      (session?'学习编号 '+session.id.slice(0,10)+' · ':'')+(status||'未登录');
    root.querySelector('[data-controls]').innerHTML=!classOrigin?'':busy?'请稍候…':session?
      button('sync','立即同步')+button('logout','退出登录'):
      button('join','使用邀请码')+button('recover','恢复账号');
  }
  function say(message){status=message;refresh();}
  async function request(path,key,body){
    const c=new AbortController();
    const timeout=setTimeout(()=>c.abort(),8000);
    try {
      const res=await fetch(classOrigin+'/'+path,{method:path==='session'?'DELETE':path==='archive'&&!body?'GET':path==='archive'?'PUT':'POST',
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},signal:c.signal,
        redirect:'error',credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer',
        body:body?JSON.stringify(body):undefined});
      if(!res.ok) throw Object.assign(Error(),{status:res.status});
      return await res.json();
    } finally {clearTimeout(timeout);}
  }
  function schedule(ms=30000){
    if(!session||timer)return;
    timer=setTimeout(()=>{timer=null;void run('auto');},ms);
  }
  function dirty(){pending=true;if(session){say('有本地记录待同步');schedule();}}
  function check(ok){if(!ok)throw Object.assign(Error(),{status:422});}
  async function login(op){
    const known=localStorage.getItem(binding);
    if(known&&op==='join')return say('此档案已绑定，请使用恢复码或切换到空档案。');
    const raw=prompt(op==='join'?'输入一次性班级邀请码':'输入个人恢复码');
    if(!raw)return;
    const key=raw.replace(/[\s-]/g,'').toLowerCase();
    if(!codePattern.test(key))return say('请输入 32 位十六进制码');
    let body;
    if(op==='join'){
      const recovery=Array.from(crypto.getRandomValues(new Uint8Array(16)),v=>v.toString(16).padStart(2,'0')).join('');
      const saved=prompt('请复制并安全保存个人恢复码，保存后点确定。若网络中断，可用此码恢复。',recovery);
      if(saved!==recovery||!confirm('确认已保存恢复码？邀请码仅可使用一次。'))return;
      body={recovery};
    }
    const next=await request(op,key,body);
    check(codePattern.test(next.id)&&/^[0-9a-f]{64}$/.test(next.token));
    const owner=localStorage.getItem(binding);
    if((owner&&owner!==next.id)||(!owner&&Object.keys(local().progress.items).length&&
      !confirm('确认档案 '+slot+' 的记录属于当前账号？将合并已有记录，并在登录期间自动同步。'))){
      await request('session',next.token);
      return say('未绑定，请切换到自己的档案。');
    }
    localStorage.setItem(binding,next.id);
    check(Number.isSafeInteger(next.expires)&&next.expires>Date.now());
    if(remember){
      const raw=JSON.stringify({origin:classOrigin,id:next.id,token:next.token,expires:next.expires});
      await credential('set',raw);
      if((await credential('get')).token!==raw)throw Object.assign(Error(),{vault:true});
    }
    session=next;
  }
  async function sync(){
    const me=session;
    const safe=()=>local().safe&&!otherBusy()&&localStorage.getItem(binding)===me.id;
    if(!safe())return say('请先核对本地存档或等待其他操作完成');
    const remote=await request('archive',me.token);
    check(remote.id===me.id&&Number.isSafeInteger(remote.revision));
    if(!safe())return say('同步已暂停，请核对档案');
    const here=local();
    let cloud,remotePrefs;
    try{
      cloud=remote.archive?decode(remote.archive,ids):null;
      remotePrefs=profileStore && remote.bookPreferences!==undefined ?
        bookPreferences(remote.bookPreferences):null;
    }catch{check(false);}
    const empty=!Object.keys(here.progress.items).length;
    if(empty&&!cloud){pending=false;return say('已连接，首次答题后自动同步');}
    let progress;
    try{progress=cloud?merge(here.progress,cloud.progress):here.progress;}
    catch{check(false);}
    const settings=empty?cloud.settings:here.settings;
    const changed=(a,b)=>JSON.stringify([a.history,a.items])!==JSON.stringify([b.history,b.items]);
    if(cloud&&changed(progress,here.progress)){
      if(!here.canReplace){schedule();return say('有云端记录，结束练习后再合并');}
      check(replace(progress,settings,'已备份并合并班级存档'));
    }
    if(!safe())return say('档案状态已改变，请重新同步');
    if(remotePrefs)acceptPrefs(remotePrefs);
    const prefs=readPrefs();
    const prefsChanged=prefs && (!remotePrefs || prefs.updatedAt>remotePrefs.updatedAt);
    const start=local();
    if(prefsChanged||!cloud||changed(progress,cloud.progress)||JSON.stringify(settings)!==JSON.stringify(cloud.settings)){
      const archive={app:'HydroVocab',schemaVersion:2,exportedAt:new Date().toISOString(),progress,settings};
      const result=await request('archive',me.token,{id:me.id,revision:remote.revision,archive,bookPreferences:prefs??undefined});
      check(result.id===me.id&&result.revision===remote.revision+1);
      if(!safe())return say('档案状态已改变，请重新核对同步结果');
      if(prefs)check(result.bookPreferences!==undefined);
      acceptPrefs(result.bookPreferences);
      const confirmed=decode(result.archive,ids);
      check(!changed(confirmed.progress,progress));
    }
    delay=30000;
    pending=local().revision!==start.revision || readPrefs()?.updatedAt!==prefs?.updatedAt;
    if(pending)dirty();else say('已同步 · '+new Date().toLocaleTimeString());
  }
  async function run(op){
    if(!classOrigin||busy||otherBusy()){if(op==='auto')schedule();return;}
    busy=true;refresh();
    try{
      if(op==='logout'){
        if(pending&&!confirm('仍有未同步记录，确定退出并保留本机进度？'))return;
        if(remember)await credential('remove');
        const old=session;session=null;clearTimeout(timer);timer=null;
        await request('session',old.token);
        return say('已退出，本机记录保留');
      }
      if(!session&&['join','recover'].includes(op))await login(op);
      if(session){say('正在同步');await sync();}
    }catch(e){
      if(e.vault)say('安全存储操作未确认，请勿将设备交给他人，请重试');
      else if(op==='logout')say('本机已退出，云端会话撤销未确认');
      else if(e.status===401){
        if(remember && session)await credential('remove').catch(()=>{});
        session=null;say('邀请码已使用、恢复码错误或会话过期，请重新验证');}
      else if(e.status===413){pending=true;say('存档超过云端容量限制，请先导出本地备份');}
      else if(e.status===422||e.status===403){pending=true;say('存档或权限检查失败，请导出本地备份并核对');}
      else if(session){pending=true;say('暂未同步，将自动重试');schedule(delay);delay=Math.min(delay*2,300000);}
      else say('连接未确认，请检查网络。若已保存恢复码，请先尝试恢复。');
      if(!panel())notify(status);
    }finally{busy=false;refresh();}
  }
  void restore().catch(()=>say('无法读取档案绑定'));
  window.addEventListener('online',()=>{if(session){clearTimeout(timer);timer=null;schedule(500);}});
  document.addEventListener('visibilitychange',()=>{if(session&&!document.hidden)schedule(1000);});
  return {render,refresh,run,dirty,busy:()=>busy,active:()=>!!session};
}
export { createClassPanel };

