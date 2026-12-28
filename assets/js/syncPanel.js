import { CONFIG, normalizeHttpsBase } from './config.js';
import { createGithubSync, githubConfig } from './githubSync.js';
import { createNetwork } from './network.js';
import { createUpdater } from './updater.js';
import { esc } from './utils.js';

const sourceKey='hydrovocab.update.source.v1';
const logKey='hydrovocab.github.last.v1';
function updateSource() {
  try { return normalizeHttpsBase(localStorage.getItem(sourceKey)); }
  catch { return CONFIG.updates.customBaseUrl; }
}

function createSyncPanel({ids,native,local,replace,open,close,notify}) {
  const sync=createGithubSync(ids,{native});
  let profile=sync.readConfig(), pending=null, busy=false, status='', nodes=[];
  let last=null;
  try { last=JSON.parse(localStorage.getItem(logKey)); } catch { /* Optional history. */ }
  const target=p=>[p.owner,p.repository,p.branch,p.file,p.apiBaseUrl].join('|');
  const stamp=v=>new Date(v).toLocaleString('zh-CN');
  const input=(key,label,value='',type='text')=>`
    <label style="display:grid;gap:5px;min-width:0;font-size:13px">${label}
      <input data-field="${key}" type="${type}" autocomplete="off" autocapitalize="none"
        autocorrect="off" spellcheck="false" value="${esc(value)}"
        style="width:100%;min-width:0;min-height:48px;border:1px solid var(--line-strong);border-radius:10px;background:var(--surface-soft);color:var(--ink);padding:10px;font-size:16px">
    </label>`;
  const button=(op,text,primary=false)=>`<button type="button" data-action="sync" data-sync="${op}"
    style="min-height:48px" class="button button-${primary?'primary':'secondary'}">${text}</button>`;
  function historyText() {
    return last?.target===target(profile) ? '上次同步 · '+stamp(last.at)+' · '+last.result : '此仓库暂无同步记录';
  }
  function remember(result) {
    last={target:target(profile),at:Date.now(),result};
    try { localStorage.setItem(logKey,JSON.stringify(last)); } catch { /* Display in memory. */ }
  }
  function render() {
    return `<section class="panel panel-pad" id="github-panel" style="overflow-wrap:anywhere">
      <div class="panel-head"><div><h3>GitHub 云端存档</h3>
        <p>手动同步到私有仓库 · 本地优先</p></div></div>
      <details ${profile.owner?'':'open'}>
        <summary style="padding:14px 0;cursor:pointer">配置仓库与凭据</summary>
        <div style="display:grid;gap:12px;grid-template-columns:minmax(0,1fr)">
          ${input('owner','GitHub 用户名',profile.owner)}
          ${input('repository','私有仓库名',profile.repository)}
          ${input('branch','分支',profile.branch)}
          ${input('file','存档 JSON 路径',profile.file)}
          ${input('apiBaseUrl','API Base URL',profile.apiBaseUrl,'url')}
          ${input('pat','Fine-grained PAT · 留空沿用原凭据','','password')}
        </div>
        <p class="storage-note">仅授权目标仓库的 Contents 读写权限。${native.secureAvailable?'Token 由本机安全存储保管。':'Token 仅在当前页面有效，重新打开后需再次输入。'}同步文件不含 Token。</p>
        <div class="modal-actions">${button('save','保存配置',true)}${button('forget','清除 Token')}</div>
      </details>
      <p data-cloud="target"></p>
      <div class="modal-actions">${button('test','测试连接')}${button('pull','拉取')}${button('push','推送',true)}</div>
      <p class="storage-note" data-cloud="last">${esc(historyText())}</p>
      <p role="status" data-cloud="status" style="margin-top:8px">${esc(status)}</p>
      <details style="margin-top:14px">
        <summary style="padding:14px 0;cursor:pointer">更新源与网络诊断</summary>
        ${input('source','自定义更新目录 · 留空恢复默认',updateSource(),'url')}
        <p class="storage-note">填写包含 version.json 的 HTTPS 目录。保存后下次启动生效。检测使用当前填写的地址，不发送 Token。</p>
        <div class="modal-actions">${button('source','保存更新源')}${button('diagnose','检测节点连通性')}</div>
        <div data-cloud="nodes" style="white-space:pre-line;font-size:13px;line-height:1.8"></div>
      </details>
    </section>`;
  }
  function refresh() {
    const root=document.getElementById('github-panel');
    if (!root) return;
    const set=(name,value)=>{root.querySelector('[data-cloud="'+name+'"]').textContent=value;};
    set('target',profile.owner ? profile.owner+'/'+profile.repository+' · '+profile.branch+' / '+profile.file : '请先保存仓库配置');
    set('last',historyText());
    set('status',status);
    set('nodes',nodes.join('\n'));
    for (const el of root.querySelectorAll('input,button')) el.disabled=busy;
  }
  function allowProxy(p) {
    if (p.apiBaseUrl===CONFIG.github.apiBaseUrl) return {};
    if (!window.confirm('该代理可读取 GitHub Token 和学习存档。仅在信任此地址时继续。\n'+p.apiBaseUrl)) return null;
    return {approvedBase:p.apiBaseUrl};
  }
  function preview(remote) {
    const here=local().progress;
    const summary=p=>stamp(p.updatedAt)+' · '+p.history.length+' 条记录';
    pending={remote,revision:local().revision};
    open('选择拉取方式',`<p>本机 · ${esc(summary(here))}</p>
      <p>云端 · ${esc(summary(remote.progress))}</p>
      <p>合并会按答题记录去重，保留本机设置。以云端为准会替换本机进度和云端提供的学习设置。写入前自动备份。</p>
      <div class="modal-actions">${button('merge','合并较新进度',true)}${button('cloud','以云端为准')}${button('local','以本地为准')}</div>
      <p>以本地为准只保留本机数据，不修改云端。</p>
      <div class="modal-actions">${button('overwrite','用本机存档覆盖云端')}</div>`);
  }
  async function run(op) {
    if (busy) return;
    const root=document.getElementById('github-panel');
    if (!root) return;
    const field=k=>root.querySelector('[data-field="'+k+'"]');
    const read=k=>field(k).value.trim();
    const readProfile=()=>githubConfig(Object.fromEntries(Object.keys(profile).map(k=>[k,read(k)])));
    let syncing=false;
    busy=true;
    status='';
    refresh();
    try {
      if (op==='forget') {
        if (!window.confirm('清除本机 GitHub Token？学习记录不受影响。')) return;
        field('pat').value='';
        await sync.clearToken();
        status='已清除本机 Token';
        return;
      }
      if (op==='source' || op==='diagnose') {
        const value=read('source');
        const base=value ? normalizeHttpsBase(value) : CONFIG.updates.customBaseUrl;
        if (op==='source') {
          if (value) localStorage.setItem(sourceKey,base);
          else localStorage.removeItem(sourceKey);
          status='更新源已保存，下次启动生效';
          nodes=[];
          return;
        }
        const api=normalizeHttpsBase(read('apiBaseUrl'));
        nodes=['正在检测…'];
        refresh();
        const probe=createUpdater(null,{network:createNetwork({customBaseUrl:base})});
        const rows=await probe.diagnose(api);
        nodes=rows.map(r=>(r.base==='GitHub API'?api:r.base)+'\n'+(r.ok?'可用':'失败 · '+r.code)+' · '+r.ms+' ms');
        if (rows.length===1) nodes.unshift('未配置更新源，仅检测 GitHub API。');
        status='节点检测完成 · '+rows.filter(r=>r.ok).length+'/'+rows.length+' 可用';
        return;
      }
      if (op==='save') {
        const p=readProfile();
        const token=read('pat');
        if (token) {
          await sync.setToken(token);
          if (native.secureAvailable && await native.getToken() !== token) {
            status='本机没有正确保存 Token，请重新粘贴后保存';
            return;
          }
          field('pat').value='';
          field('pat').removeAttribute('aria-invalid');
        }
        profile=sync.saveConfig(p);
        const present=native.secureAvailable ? !!(await native.getToken()) : !!token;
        status=present ? '配置已保存，已读取 Token，请测试连接' :
          native.secureAvailable ? '仓库已保存，尚未读取到 Token。请粘贴完整凭据并再次保存' :
          '配置已保存。浏览器重开后需重新输入 Token';
        if (native.secureAvailable && !present) root.querySelector('details').open=true;
        return;
      }
      if (op==='local') {
        close();
        status='保留本地进度，云端未改动';
        return;
      }
      if (read('pat') || target(readProfile())!==target(profile)) {
        status='请先保存修改后的配置';
        return;
      }
      const here=local();
      const fromPreview=['merge','cloud','overwrite'].includes(op);
      if (fromPreview && (!pending || here.revision!==pending.revision)) {
        close();
        status='本机记录已更新，请重新拉取';
        return;
      }
      if (op!=='test' && !here.safe) {
        status='本机存档异常，请先导出并核对进度';
        return;
      }
      if (op==='merge' || op==='cloud') {
        if (op==='cloud' && !window.confirm('确认用云端存档替换本机进度？')) return;
        const next=sync.resolve(here,pending.remote,op);
        if (!replace(next.progress,next.settings,'云端存档已应用')) {
          status='本地备份或保存失败，已取消拉取';
          return;
        }
        status=op==='merge'?'已合并到本机，推送后才会更新云端':'已恢复云端存档';
        remember(op==='merge'?'拉取并合并':'云端恢复');
        return;
      }
      if (!['test','pull','push','overwrite'].includes(op)) return;
      if (op==='overwrite' && !window.confirm('确认替换云端文件？云端独有的记录将从当前版本移除。')) return;
      const options=allowProxy(profile);
      if (!options) return;
      if (op==='overwrite') {
        options.expectedSha=pending.remote.sha;
        close();
      }
      syncing=op!=='test';
      status={test:'正在测试连接…',pull:'正在读取云端…',push:'正在推送…',overwrite:'正在核对云端版本…'}[op];
      refresh();
      if (op==='test') {
        const info=await sync.test(profile,options);
        status=info.exists?'连接成功，已找到存档':'连接成功，404 · 文件不存在，首次推送将创建';
      } else if (op==='pull') {
        const remote=await sync.pull(profile,options);
        if (!root.isConnected || document.querySelector('.modal-card')) {
          status='拉取预览已取消，未修改本机';
          return;
        }
        status='已读取云端，尚未修改本机';
        preview(remote);
      } else {
        await sync.push(profile,here,options);
        remember('推送成功');
        status=local().revision===here.revision?'已推送到私有仓库':'已推送开始时的记录，新进度仍在本机';
      }
    } catch (e) {
      if (e.code==='INVALID_TOKEN') {
        root.querySelector('details').open=true;
        status='本机未读取到有效格式的 Token，尚未请求 GitHub。请粘贴完整 Token，保存配置后测试连接。';
        field('pat').setAttribute('aria-invalid','true');
        return;
      }
      const detail=e.code && typeof e.code==='string' ? e.message : '请检查地址、存储权限或存档内容';
      status=syncing ? '云端同步失败。'+(local().safe?'进度已安全存本地。':'请先导出本机进度。')+detail : detail;
      if (syncing) remember('同步失败');
      if (op==='diagnose') nodes=[];
      if (document.querySelector('.modal-card')) notify(status);
    } finally {
      busy=false;
      refresh();
      if (!root.isConnected && status && !document.getElementById('github-panel')) notify(status);
    }
  }
  return {render,refresh,run,isBusy:()=>busy,dismiss:()=>{pending=null;}};
}

export { createSyncPanel, updateSource };
