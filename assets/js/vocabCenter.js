import { esc } from './utils.js';
import { readVocabFile, commitVocab, exportVocab } from './vocabImporter.js';
import { filterVocabulary } from './vocabFilter.js';

const ranges=[['all','全部词汇'],['syllabus','全部大纲词'],['high_frequency','高频核心词'],
  ['unmastered','仅未掌握'],['wrong','历史错词'],['due','待复习']];
const groups=[['custom','我的导入'],['professional','专业英语'],['postgraduate','考研英语'],
  ['college','大学英语'],['international','出国考试']];
const clearFilters=()=>({tags:[],unmastered:false,wrong:false,due:false});
function control(action,label,id='',extra=''){
  return `<button type="button" data-vc="${action}" data-book="${esc(id)}" ${extra}>${esc(label)}</button>`;
}
function createVocabCenter({db,lookup,store,onStudy,onBrowse,onChanged=()=>{},saveFile,notify=()=>{}}){
  if(store && store.scope!==db.scope)throw Error('档案与词库不匹配');
  let root,manager,available,busy=false,message='',filters=clearFilters(),dialog=null;
  function status(text){
    message=text;
    const el=root?.querySelector('[data-report]');
    if(el)el.textContent=text;
    else if(text)notify(text);
  }
  function result(){return filterVocabulary(manager.items(),lookup,filters);}
  function snapshot(){
    return {manager,bookId:manager.current(),filters:{...filters,tags:[...filters.tags]},...result()};
  }
  async function restore(){
    const state=await db.restore();
    manager=state.manager;
    available=state.available;
    if(state.skipped.length)status('部分本地词书无法读取，请检查备份');
  }
  function draw(){
    if(!root||!manager)return;
    const list=manager.list(),book=list.find(b=>b.active);
    const stats=result();
    const active=k=>k==='all'?!filters.tags.length&&!filters.wrong&&!filters.due&&!filters.unmastered:
      filters.tags.includes(k)||filters[k]===true;
    function card(b){
      const latest=available.books.find(x=>x.id===b.id);
      const update=b.installed&&b.downloadable&&latest?.status==='available'&&latest.version!==b.installedVersion;
      const state=b.builtin?'内置':b.installed?'已离线保存':b.downloadable?'可下载':'待发布';
      return `<article class="vc-card" data-current="${b.active}">
        <h4>${esc(b.name)}</h4><small>${b.total==null?'':b.total+' 条 · '}${state}</small>
        ${b.installed?control('select',b.active?'正在学习':'切换词书',b.id,b.active?'disabled':''):
          b.downloadable?control('download','下载词书',b.id):''}
        ${update?control('download','更新词书',b.id):''}
        ${b.id.startsWith('custom-')?control('export','导出 JSON',b.id):''}
        ${b.installed&&!b.builtin?control('remove',b.id.startsWith('custom-')?'移除词书':'删除缓存',b.id):''}
      </article>`;
    }
    root.innerHTML=`<header><h1>词库中心</h1>${control('import','＋ 导入词库')}</header>
      <section class="vc-focus">
        <small>正在学习</small><h2>${esc(book.name)}</h2>
        <div class="vc-meter"><i style="width:${stats.total?100*stats.mastered/stats.total:0}%"></i></div>
        <div class="vc-stats">${[['范围内',stats.total],['已掌握',stats.mastered],['待复习',stats.due]]
          .map(([label,n])=>`<span><b>${n}</b>${label}</span>`).join('')}</div>
        <div class="vc-pair">${control('study','开始学习','',stats.total?'':'disabled')}${control('browse','浏览词汇','',stats.total?'':'disabled')}</div>
        ${book.readingCount?control('readings','数字与公式读法 · '+book.readingCount+' 条'):''}
      </section>
      <section><h3>学习范围</h3><div class="vc-tags">${ranges.map(([key,label])=>
        control('filter',label,key,'aria-pressed="'+active(key)+'"')).join('')}</div>
        <p>${stats.total?'条件可叠加，选择「全部词汇」重置。':'没有匹配词条，请放宽筛选条件。'}</p>
      </section>
      <div role="status" data-report>${esc(message)}</div>
      <header><h3>选择词书</h3>${control('refresh','检查更新')}</header>
      ${groups.map(([id,title])=>{
        const books=list.filter(b=>b.category===id);
        return books.length?`<section><h3>${title}</h3><div class="vc-grid">${books.map(card).join('')}</div></section>`:'';
      }).join('')}`;
    lock();
  }
  function lock(){
    if(!root)return;
    root.setAttribute('aria-busy',String(busy));
    for(const el of root.querySelectorAll('[data-vc]')){
      if(busy&&!el.disabled){el.dataset.wait='1';el.disabled=true;}
      if(!busy&&el.dataset.wait){el.disabled=false;delete el.dataset.wait;}
    }
  }
  async function task(fn){
    if(busy)return;
    busy=true;lock();
    try{await fn();}
    catch(e){
      const reason={OFFLINE:'线路不可用，已保留本地词书',NO_SOURCE:'尚未配置词库地址',
        NO_TRUST_KEY:'尚未配置目录验签密钥',QuotaExceededError:'存储空间不足，请先导出备份'}[e.code]||
        (e.name==='QuotaExceededError'?'存储空间不足，请先导出备份':'操作未完成，请检查文件、网络或本地存储。');
      status(reason);
    }finally{busy=false;lock();}
  }
  async function activate(id){
    await db.select(id);
    manager.select(id);
    filters=clearFilters();
    changed();
  }
  function changed(){
    draw();
    try{store?.selectBook({bookId:manager.current(),...filters});}
    catch{status('已切换，筛选偏好未保存');}
    onChanged(snapshot());
  }
  function toggle(key){
    if(key==='all')filters=clearFilters();
    else if(['unmastered','wrong','due'].includes(key))filters[key]=!filters[key];
    else if(['syllabus','high_frequency'].includes(key)){
      filters.tags=filters.tags.includes(key)?filters.tags.filter(t=>t!==key):[...filters.tags,key];
    }
    status('');changed();
    root.querySelector('[data-vc="filter"][data-book="'+key+'"]')?.focus({preventScroll:true});
  }
  async function download(id){
    status('正在下载并校验词书…');
    await db.download(id);
    await restore();
    status('词书已保存，可以离线使用');draw();
  }
  async function exportBook(id){
    const json=exportVocab(await db.read(id));
    const filename=id+'.json';
    if(saveFile)return saveFile(filename,json);
    const url=URL.createObjectURL(new Blob([json],{type:'application/json'}));
    const a=document.createElement('a');
    a.download=filename;a.href=url;a.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
  async function preview(file){
    const data=await readVocabFile(file);
    if(!manager)await restore();
    const d=document.createElement('dialog');
    d.className='vc-dialog';dialog=d;
    d.setAttribute('aria-label','导入预览');
    d.innerHTML=`<form><h2>导入预览</h2>
      <p>有效 ${data.total} 条 · 重复 ${data.duplicates} 条 · 异常 ${data.invalid} 条</p>
      <label>词书名称<input name="title" required maxlength="100" value="${esc(data.name)}"></label>
      <div class="vc-pair"><label><input type="checkbox" name="syllabus" checked> 大纲词</label>
        <label><input type="checkbox" name="high_frequency"> 高频词</label></div>
      ${data.preview.map(w=>`<p><b>${esc(w.en)}</b> · ${esc(w.zh)}</p>`).join('')}
      ${data.errors.length?`<details><summary>查看异常行</summary>${data.errors.map(e=>`<p>第 ${e.line} 行 · ${esc(e.reason)}</p>`).join('')}</details>`:''}
      <p role="status">${data.total?'仅导入有效词条，重复项保留首次释义。':'未找到有效词条，请检查文件格式。'}</p>
      <div class="vc-pair"><button type="button">取消</button><button type="submit" ${data.total?'':'disabled'}>确认导入</button></div>
    </form>`;
    document.body.append(d);
    const form=d.querySelector('form'),cancel=form.querySelector('button'),submit=form.querySelector('[type=submit]');
    const report=form.querySelector('[role=status]');
    cancel.onclick=()=>d.close();
    d.oncancel=e=>{if(submit.disabled&&data.total)e.preventDefault();};
    d.onclose=()=>{d.remove();if(dialog===d)dialog=null;};
    form.onsubmit=async e=>{
      e.preventDefault();
      if(submit.disabled||busy)return;
      const fields=new FormData(form),name=fields.get('title').trim();
      if(!name){report.textContent='请填写词书名称';return;}
      cancel.disabled=submit.disabled=true;
      const tags=['syllabus','high_frequency'].filter(t=>fields.has(t));
      await task(async()=>{
        let book;
        try{book=await commitVocab(db,data,name,tags);}
        catch{report.textContent='保存失败，请检查可用空间和词书名称。';cancel.disabled=submit.disabled=false;return;}
        d.close();
        manager.install(book);
        status('已导入 '+book.items.length+' 条');
        await activate(book.id);
      });
    };
    d.showModal();
  }
  function pick(){
    if(busy||dialog)return;
    const input=document.createElement('input');
    input.type='file';input.accept='.json,.csv,.txt,application/json,text/csv,text/plain';
    input.onchange=()=>{if(input.files[0])void task(()=>preview(input.files[0]));};
    input.click();
  }
  function handle(e){
    const btn=e.target.closest('[data-vc]');
    if(!btn||busy)return;
    const id=btn.dataset.book;
    switch(btn.dataset.vc){
      case 'import':return pick();
      case 'study':return onStudy(snapshot());
      case 'browse':return onBrowse(snapshot());
      case 'readings':return onStudy({manager,bookId:manager.current(),filters:clearFilters(),
        ...filterVocabulary(manager.items('readings'),lookup),readings:true});
      case 'filter':return toggle(id);
      case 'select':return task(()=>activate(id));
      case 'download':return task(()=>download(id));
      case 'export':return task(()=>exportBook(id));
      case 'refresh':return task(async()=>{
        status('正在检查词书目录…');await db.refreshCatalog();await restore();status('目录已检查');draw();
      });
      case 'remove':return task(async()=>{
        if(!confirm('移除本机词书？学习记录保留。自定义词书请先导出。'))return;
        const current=manager.current()===id;
        await db.remove(id);manager.remove(id);
        if(current){filters=clearFilters();changed();}else draw();
      });
    }
  }
  async function mount(el){
    if(root)root.removeEventListener('click',handle);
    root=el;root.classList.add('vc-center');root.addEventListener('click',handle);
    await restore();
    const prefs=store?.preferences();
    if(prefs?.bookId===manager.current()){
      const {tags,unmastered,wrong,due}=prefs;
      filters={tags:[...tags],unmastered,wrong,due};
    }
    draw();
  }
  return {mount,pick,refresh:draw,snapshot,closePreview:()=>{
    if(!dialog?.open)return false;dialog.requestClose?dialog.requestClose():dialog.close();return true;
  }};
}
export { createVocabCenter };

