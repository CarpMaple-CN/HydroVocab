import { createVoicePack } from './voicePack.js';
import { createRadioPlayer, radioDefaults } from './radioPlayer.js';
import { createPaper, previewPaper, paperModes, paperRanges } from './printExport.js';
import { createClozeMode, renderClozeDetails } from './clozeMode.js';
import { createClassPanel } from './classPanel.js';
import { createDatabase } from './database.js';
import { esc, clamp, asInt, normalizeLabel, localDateKey, todayKey, dateOffsetKey, weekdayShort, uniqueBy } from './utils.js';
import { createSpelling, spellingSummary } from './spelling.js';
import { createAudio } from './audio.js';
import { freshProgress, rebuild, decode } from './schema.js';
import { PROGRESS_KEY, createProfileStorage, createStorage, merge } from './storage.js';
import { scheduler } from './scheduler.js';
import { statistics } from './statistics.js';
import { choices, attempt, select, needsRetry, retry, canRate } from './quiz.js';
import { createVocabCenter } from './vocabCenter.js';
import { createVocabDatabase } from './vocabDatabase.js';
import { createVocabManager } from './vocabManager.js';
import { createWordProgress } from './wordProgress.js';
import { CONFIG, EMBEDDED_CATALOG } from './config.js';
import { createNativeBridge } from './native.js';
import { createNetwork, decodeText } from './network.js';
import { createUpdater } from './updater.js';
import { createSyncPanel, updateSource } from './syncPanel.js';

// Keep the exact signed bytes from the successful mirror. Parsing and
// serializing the manifest again would invalidate its native signature.
function androidUpdates(native, plugin, report) {
  let host='';
  const transport = createNetwork({customBaseUrl:updateSource()},async (url,options)=>{
    const response=await fetch(url,options);
    host=new URL(url).hostname;
    if(!response.ok || !response.body || !/web-update\.zip|vocabulary\.json/.test(url))return response;
    const label=url.endsWith('.zip')?'前端补丁':'内置词库';
    report({status:'正在下载'+label});
    if(typeof TransformStream==='undefined')return response;
    let received=0;
    const size=response.headers.get('content-encoding')?0:Number(response.headers.get('content-length'));
    const body=response.body.pipeThrough(new TransformStream({
      transform(chunk,controller){
        received+=chunk.byteLength;
        if(!options.signal.aborted)report({status:'正在下载'+label+' · '+Math.ceil(received/1024)+' KB'+
          (size>0?' / '+Math.ceil(size/1024)+' KB':'')});
        controller.enqueue(chunk);
      }
    }));
    return new Response(body,{headers:response.headers,status:response.status});
  });
  const proofs = new WeakMap();
  const network = {
    diagnose: transport.diagnose,
    first: validate => transport.first(async get => {
      const files = new Map();
      const result = await validate(async name => {
        const bytes = await get(name);
        if (name === 'version.json' || name === 'version.sig') files.set(name, bytes);
        return bytes;
      });
      if (files.size === 2) {
        proofs.set(result, files);
        report({host,latest:result.apkVersion,web:result.webVersion});
      }
      return result;
    })
  };
  function encode(bytes) {
    const parts = [];
    for (let i = 0; i < bytes.length; i += 16384) {
      parts.push(String.fromCharCode(...bytes.subarray(i, i + 16384)));
    }
    return btoa(parts.join(''));
  }
  async function stageWeb(zip, manifest) {
    const files = proofs.get(manifest);
    const staged = await plugin.stage({
      manifestBase64: encode(files.get('version.json')),
      signatureBase64: decodeText(files.get('version.sig')).trim(),
      zipBase64: encode(zip)
    });
    if (staged?.version !== manifest.webVersion) throw new Error('暂存版本不匹配');
  }
  return createUpdater(window.HYDROVOCAB_DATA, {native, network, stageWeb: plugin ? stageWeb : null});
}

(async () => {
  'use strict';

  const native = createNativeBridge();
  const live = native.android && window.Capacitor.isPluginAvailable?.('LiveUpdate')
    ? window.Capacitor.Plugins?.LiveUpdate : null;
  const updates={busy:false,status:'尚未检查',apk:'读取中',latest:'',web:'',host:'',time:''};
  const updater = native.android ? androidUpdates(native, live, updateStatus) : null;
  if(native.android)native.appInfo().then(info=>updateStatus({apk:info.version+' ('+info.build+')'}))
    .catch(()=>updateStatus({apk:'读取失败'}));
  const DATA = updater ? await updater.load() : window.HYDROVOCAB_DATA;
  const APP_VERSION = CONFIG.webVersion;
  const SESSION_SIZE = 20;
  const MODES = {
    'en-zh': {
      label: '英译汉',
      short: 'E → 汉',
      instruction: '先在心里说出中文，再揭晓答案',
      answerLabel: '中文释义',
    },
    'zh-en': {
      label: '汉译英',
      short: '汉 → E',
      instruction: '从四个选项中选出最准确的英文表达',
      answerLabel: '正确答案',
    },
  };
  const FILTERS = [
    { id: 'all', label: '全部' },
    { id: 'new', label: '未学习' },
    { id: 'weak', label: '待强化' },
    { id: 'mastered', label: '已掌握' },
    { id: 'flagged', label: '待核对' },
  ];
  const GOAL_OPTIONS = [30, 60, 90];
  const LETTERS = ['A', 'B', 'C', 'D'];

  const main = document.getElementById('main');
  const modalRoot = document.getElementById('modalRoot');
  const toastRoot = document.getElementById('toastRoot');
  const liveRegion = document.getElementById('liveRegion');

  if (!DATA || !Array.isArray(DATA.items) || DATA.items.length === 0) {
    main.innerHTML = '<div class="fatal-card">词库数据没有加载成功。请确认 <code>data/vocabulary-data.js</code> 与页面在同一个文件夹中，然后刷新页面。</div>';
    return;
  }

  let ITEMS, ITEMS_BY_ID, SECTIONS, sectionById, totalItems, words, readings, spelling;
  let bookName, builtinBook, allRows, allIds, browsing=false;

  // Keep device preferences outside the strict cross-version archive.
  // Slot 1 keeps all V2 keys, including the single native backup and GitHub vault.
  // Each other slot is local only. Freeze the namespace for this page lifetime.
  const slotKey = 'hydrovocab.localSlot.v1';
  const slot = Number(localStorage.getItem(slotKey) ?? '1');
  if (!Number.isInteger(slot) || slot < 1 || slot > 100) throw Error('Invalid local slot');
  const prefix = slot === 1 ? '' : 'hv.slot.' + slot + '.';
  const examKey = prefix + 'hydrovocab.examMode.v1';
  const progressKey = prefix + PROGRESS_KEY;
  let switching = false;
  async function switchSlot() {
    const next = Number(document.getElementById('local-slot')?.value);
    if (switching || !Number.isInteger(next) || next < 1 || next > 100 || next === slot) return;
    if (syncPanel?.isBusy() || classroom.busy()) return showToast('请等待同步完成');
    if (!confirm('切换到档案 ' + next + '？将结束本组练习，已提交的答题记录会保留。')) return;
    switching = true;
    try {
      const state = await store.flush();
      if (!ui.storageOK || state.conflict || state.local === 'error' || syncPanel?.isBusy() || classroom.busy()) {
        return showToast('请先等待保存完成并核对本机进度');
      }
      localStorage.setItem(slotKey, String(next));
      if (localStorage.getItem(slotKey) !== String(next)) throw Error();
      location.reload();
    } catch { showToast('切换失败，当前档案未清除'); }
    finally { switching = false; }
  }
  let examMode = false;
  try { examMode = localStorage.getItem(examKey) === '1'; } catch { /* Session only. */ }
  let previousTab = 'home';

  const ui = {
    view: 'home',
    library: { query: '', filter: 'all', section: 'all', expanded: null },
    session: null,
    deferredPrompt: null,
    isStandalone:
      native.android ||
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true,
    isSingleFile:
      Boolean(window.__HYDROVOCAB_SINGLE_FILE__) || window.location.protocol === 'file:',
    storageOK: true,
    modalOpen: false,
    lastFocused: null,
    scrollAnswer: false,
    pendingImport: null,
    warnedStorage: false,
  };


  // Keep legacy progress keys. Book data and display preferences have their own scope.
  const context={catalog:EMBEDDED_CATALOG,builtin:DATA,
    channel:slot===1?'personal':'class',profileId:String(slot)};
  const resolver=createWordProgress(createVocabManager(context));
  const profile=createProfileStorage(resolver);
  // A damaged optional filter must never block study or overwrite the saved selection.
  let preferenceWarning=false;
  const preferences={
    scope:profile.scope,
    selectBook:profile.selectBook,
    preferences(){
      try{return profile.preferences();}
      catch{preferenceWarning=true;return null;}
    }
  };
  const bookDatabase=createVocabDatabase({...context,network:createNetwork({customBaseUrl:updateSource()})});
  // A failed initial book read must not prevent offline hydro practice.
  let firstRead=true;
  const db={...bookDatabase,async restore(){
    if(!firstRead)return bookDatabase.restore();
    firstRead=false;
    try{return await bookDatabase.restore();}
    catch{
      return {manager:createVocabManager(context),available:EMBEDDED_CATALOG,skipped:['local']};
    }
  }};
  const store = slot === 1 ? createStorage(resolver.ids) : createStorage(resolver.ids,
    () => ({
      getItem: k => localStorage.getItem(prefix + k),
      setItem: (k,v) => localStorage.setItem(prefix + k,v)
    }), {
      progressKey,
      database: createDatabase(resolver.ids, {
        factory: () => ({open: (name,version) => indexedDB.open(prefix + name,version)})
      }),
      native: {backupAvailable:false}
    });
  let {progress,settings,error}=await store.initialize();
  ui.storageOK=!error;
  const syncPanel=slot !== 1 ? null : createSyncPanel({
    ids:resolver.ids,native,open:openModal,close:closeModal,notify:showToast,replace:replaceData,
    local:()=>{
      const state=store.report();
      return {progress,settings,bookPreferences:preferences.preferences(),revision:state.revision,safe:ui.storageOK && !state.conflict};
    }
  });
  const classroom=createClassPanel({
    slot,ids:resolver.ids,replace:replaceData,notify:showToast,
    otherBusy:()=>switching || !!syncPanel?.isBusy(),
    local:()=>({progress,settings,revision:store.report().revision,
      safe:ui.storageOK && !store.report().conflict,
      canReplace:!ui.modalOpen && !ui.session && ['settings','home'].includes(ui.view)})
  });
  const schedule=(pool=ITEMS,mode=ui.session?.mode)=>scheduler(pool,progress,settings,mode,{examMode});
  const centerRoot=document.createElement('div');
  const center=createVocabCenter({
    db,store:preferences,lookup:key=>resolver.lookup(progress,key),notify:showToast,
    saveFile:native.filesAvailable?(name,json)=>native.exportFile(name,json):undefined,
    onChanged(state){
      applyRange(state);
      if(ui.view!=='library'||browsing){browsing=false;renderApp();}
    },
    onBrowse(state){applyRange(state);browsing=true;renderApp();window.scrollTo(0,0);},
    onStudy(state){
      applyRange(center.snapshot());
      startQuiz('en-zh',null,'library',!!state.readings);
    }
  });
  // Filters restrict targets. Distractors may come from the full active book.
  function applyRange({manager,bookId,items}){
    builtinBook=bookId===EMBEDDED_CATALOG.defaultBookId;
    bookName=manager.list().find(b=>b.id===bookId).name;
    SECTIONS=builtinBook?DATA.sections:[{id:'book',title:bookName}];
    sectionById=new Map(SECTIONS.map(s=>[s.id,s]));
    allRows=resolver.project(manager.items('all')).map(row=>builtinBook?row:{
      ...row,notes:row.notes||[],examples:row.examples||[],sectionId:'book',
      sectionTitle:bookName,sections:SECTIONS
    });
    allIds=new Map(allRows.map(row=>[row.id,row]));
    const wanted=new Set(items.map(row=>row.wordKey));
    words=allRows.filter(row=>wanted.has(row.wordKey));
    readings=allRows.filter(row=>row.kind==='reading');
    ITEMS=words;
    ITEMS_BY_ID=new Map([...words,...readings].map(row=>[row.id,row]));
    totalItems=ITEMS.length;
    ui.session=null;
    ui.library={query:'',filter:'all',section:'all',expanded:null};
    spelling=createSpelling(words,()=>schedule(words,'spelling'),record);
  }
  // Recompute history-dependent filters between sessions, never mid-answer.
  function refreshRange(){
    if(ui.session && ui.session.completed<ui.session.target)return;
    const state=center.snapshot();
    if(state.items.length!==words.length ||
       state.items.some((row,i)=>row.wordKey!==words[i].wordKey))applyRange(state);
  }
  function scopedProgress(){
    const active=new Set(ITEMS.map(row=>row.id));
    return {...progress,history:progress.history.filter(e=>active.has(e.id)),
      items:Object.fromEntries(Object.entries(progress.items).filter(([id])=>active.has(id)))};
  }
  function paintVoice({status,busy,installed}){
    const line=document.getElementById('voice-status');
    if(!line)return;
    line.textContent=status;
    const dl=document.getElementById('voice-install');
    dl.disabled=busy;
    dl.textContent=installed?'重新下载':'下载中英文离线包';
    document.getElementById('voice-import').disabled=busy;
    for(const button of document.querySelectorAll('[data-voice-test]'))button.disabled=busy||!installed;
  }
  const voice=createVoicePack({changed:paintVoice});
  // Unlock Web Audio in the actual tap, before any asynchronous voice loading.
  function trainingAudio(notify){
    const host={
      get speechSynthesis(){return voice.state().installed?null:window.speechSynthesis;},
      get SpeechSynthesisUtterance(){return window.SpeechSynthesisUtterance;}
    };
    const engine=createAudio({host,adapter:voice,notify:msg=>notify(voice.state().installed?msg:
      '请到设置 → 离线语音下载安装中英文语音包')});
    return {...engine,play(item,state){voice.unlock();return engine.play(item,state);}};
  }
  const audio=trainingAudio(message=>showToast(message,4200));
  const statusOf=item=>schedule().statusOf(item);
  const isWeak=item=>schedule().isWeak(item);
  const getWeakItems=n=>schedule().getWeakItems(n);
  const statsApi=()=>statistics(ITEMS,scopedProgress(),settings,isWeak);
  const getStats=()=>statsApi().getStats();
  const getActivity=()=>statsApi().getActivity();
  const getMasteryBuckets=()=>statsApi().getMasteryBuckets();
  const getStreakDays=()=>statsApi().getStreakDays();

  function persist() {
    try {
      const warning=store.save(progress,settings);
      classroom.dirty();
      ui.storageOK=true;
      if (warning) showToast('进度已保存，快照失败，请导出备份');
    } catch {
      ui.storageOK=false;
      showToast('写入失败，请先导出当前进度再刷新');
    }
  }
  function record(e) {
    if (!progress.history.includes(e)) progress.history.push(e);
    rebuild(progress);
    persist();
  }
  function icon(name, size = 20) {
    const paths = {
      arrowRight: '<path d="M5 12h14m0 0-5-5m5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
      arrowUpRight: '<path d="M7 17 17 7m0 0H9m8 0v8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
      chevronDown: '<path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
      chevronLeft: '<path d="m14 6-6 6 6 6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
      check: '<path d="m5 12.5 4.3 4.3L19 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
      x: '<path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
      bolt: '<path d="M13.2 2.8 5.6 13h5.2l-.8 8.2L18.4 11h-5.2l.8-8.2Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>',
      book: '<path d="M5 4.5h9.5A2.5 2.5 0 0 1 17 7v13H7a2 2 0 0 1-2-2V4.5Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M17 7h2v13H7m2-11h6m-6 4h6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
      chart: '<path d="M4 19.5h16M6.5 16V9.5m5 6.5V5.5m5 10v-4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
      spark: '<path d="m12 3 1.7 5.2L19 10l-5.3 1.8L12 17l-1.7-5.2L5 10l5.3-1.8L12 3Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="m18.5 15 .7 2.1 2.1.7-2.1.7-.7 2.1-.7-2.1-2.1-.7 2.1-.7.7-2.1Z" fill="currentColor"/>',
      target: '<circle cx="12" cy="12" r="8.3" fill="none" stroke="currentColor" stroke-width="1.7"/><circle cx="12" cy="12" r="4.8" fill="none" stroke="currentColor" stroke-width="1.7"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/>',
      download: '<path d="M12 3v11m0 0 4-4m-4 4-4-4M5 17v2h14v-2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
      upload: '<path d="M12 16V5m0 0-4 4m4-4 4 4M5 17v2h14v-2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
      reset: '<path d="M5 8V4m0 0h4M5 4l3.2 3.2A7 7 0 1 1 5.8 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
      bookOpen: '<path d="M4 5.5h5.5A2.5 2.5 0 0 1 12 8v12a2.5 2.5 0 0 0-2.5-2.5H4v-12Zm16 0h-5.5A2.5 2.5 0 0 0 12 8v12a2.5 2.5 0 0 1 2.5-2.5H20v-12Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
      layers: '<path d="m12 3 8 4.5-8 4.5-8-4.5L12 3Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="m4 12 8 4.5 8-4.5M4 16.5 12 21l8-4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
      info: '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 10.8v5.4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><circle cx="12" cy="7.8" r="1.1" fill="currentColor"/>',
      search: '<circle cx="11" cy="11" r="6.8" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m16.2 16.2 4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
      trophy: '<path d="M8 4h8v4.5a4 4 0 0 1-8 0V4Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M8 6H4.5v1.5A4.5 4.5 0 0 0 9 12m7-6h3.5v1.5A4.5 4.5 0 0 1 15 12m-3 1v4m-3 2h6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
    };
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${paths[name] || ''}</svg>`;
  }

  function audioButton(item) {
    return `<button type="button" class="button button-secondary" data-action="listen"
      data-id="${esc(item.id)}" style="min-width:48px;min-height:48px;padding:8px 12px;white-space:nowrap"
      aria-label="朗读英文" aria-pressed="false">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M3 9h4l5-5v16l-5-5H3zM16 8q4 4 0 8M19 5q7 7 0 14"/>
      </svg><span>发音</span></button>`;
  }

  function listen(button) {
    const item=ITEMS_BY_ID.get(button.dataset.id);
    if (!item || !main.contains(button)) return;
    if (ui.view==='quiz') {
      if (item!==currentItem()) return;
      if (!ui.session.current.revealed && (ui.session.mode!=='en-zh' || item.kind==='reading')) return;
    } else if (ui.view==='spelling') {
      const card=spelling.current();
      if (!card.result || card.item!==item) return;
    } else if (ui.view!=='library') return;
    audio.play(item,playing=>{
      button.setAttribute('aria-pressed',String(playing));
      button.setAttribute('aria-label',playing?'停止朗读':'朗读英文');
      button.querySelector('span').textContent=playing?'停止':'发音';
    });
  }

  function phoneticMarkup(item, context = 'quiz') {
    if (item.phonetic) {
      return `<span class="${context === 'quiz' ? 'quiz-phonetic' : 'word-phonetic'}">${esc(item.phonetic)}</span>`;
    }
    if (context === 'quiz') {
      return '<span class="quiz-phonetic is-empty">音标暂缺 · 原资料未提供</span>';
    }
    return '';
  }

  function kindLabel(kind) {
    return (
      {
        word: '单词',
        phrase: '短语',
        abbr: '缩写',
        reading: '符号读法',
      }[kind] || '词条'
    );
  }

  function kindTag(kind) {
    return `<span class="mini-tag">${esc(kindLabel(kind))}</span>`;
  }

  /* ————— Session ————— */
  function startQuiz(mode, focusId, from, reading = false) {
    if (!Object.hasOwn(MODES,mode)) return;
    if(!focusId)refreshRange();
    if (focusId) reading = ITEMS_BY_ID.get(focusId)?.kind === 'reading';
    const pool = reading ? readings : words;
    if (!pool.length) {navigate('library');return showToast('当前范围没有可练习词条，请调整筛选');}
    const session = {
      mode,
      reading,
      target: focusId ? 1 : reading ? pool.length : Math.min(SESSION_SIZE,pool.length),
      completed: 0,
      ratings: { known: 0, fuzzy: 0, unknown: 0 },
      wrongIds: [],
      recentIds: [],
      usedIds: [],
      focusId: focusId || null,
      focusConsumed: false,
      current: null,
      startedAt: Date.now(),
      from: from || null,
    };
    ui.session = session;
    prepareCurrent();
    ui.view = 'quiz';
    renderApp();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function resumeQuiz() {
    if (!ui.session) return;
    ui.view = 'quiz';
    renderApp();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function prepareCurrent() {
    const session = ui.session;
    if (!session) return;
    if (session.completed >= session.target) {
      session.current = null;
      return;
    }
    let item = null;
    if (session.focusId && !session.focusConsumed) {
      item = ITEMS_BY_ID.get(session.focusId);
      session.focusConsumed = true;
    }
    if (!item) {
      const exclude = new Set(session.usedIds);
      if (session.current && session.current.itemId) exclude.add(session.current.itemId);
      item = schedule(session.reading ? readings : words,session.mode).drawItem(exclude);
    }
    if (!item) return;
    session.recentIds.push(item.id);
    session.usedIds.push(item.id);
    if (session.recentIds.length > 10) session.recentIds = session.recentIds.slice(-10);
    const optionData = session.mode === 'zh-en' ? choices(allRows,allIds,item) : null;
    if(optionData && optionData.options.length<2){
      session.mode='en-zh';
      showToast('缺少可区分的选项，本组改为英译汉自测');
    }
    session.current = {
      itemId: item.id,
      revealed: false,
      selected: null,
      options: optionData ? optionData.options : [],
      answerIndex: optionData ? optionData.answerIndex : -1,
    };
  }

  function currentItem() {
    return ui.session && ui.session.current
      ? ITEMS_BY_ID.get(ui.session.current.itemId)
      : null;
  }

  function revealCurrent() {
    if (ui.session?.mode!=='en-zh') return;
    if (!ui.session || !ui.session.current || ui.session.current.revealed) return;
    ui.session.current.revealed = true;
    ui.scrollAnswer = true;
    renderApp();
    announce('答案已显示');
  }


  function chooseOption(index) {
    const c=ui.session?.current;
    if (!c || ui.session.mode!=='zh-en' || !select(c,index)) return;
    record(c.event);
    ui.scrollAnswer=true;
    renderApp();
    announce(needsRetry(c)?'请查看答案后重答':'回答正确');
  }

  function rateCurrent(rating) {
    const session=ui.session, item=currentItem(), c=session?.current;
    if (!item || !canRate(c,session.mode,rating)) return;
    const choiceWrong=c.event?.firstAttemptCorrect===false;
    const e=c.event || attempt(item.id,session.mode);
    e.rating=rating;
    record(e);
    session.ratings[rating] += 1;
    if (rating !== 'known' || choiceWrong) {
      if (!session.wrongIds.includes(item.id)) session.wrongIds.push(item.id);
    }
    session.completed += 1;
    session.current = null;
    if (session.completed >= session.target) {
      ui.scrollAnswer = false;
      renderApp();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      announce('本组学习完成');
      return;
    }
    prepareCurrent();
    renderApp();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    announce('下一词');
  }

  function skipCurrent() {
    if (needsRetry(ui.session?.current)) return showToast('请先完成重答');
    if (!ui.session) return;
    ui.session.current = null;
    prepareCurrent();
    ui.scrollAnswer = false;
    renderApp();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    showToast('已换一词，未计入自评');
  }

  function exitQuiz() {
    ui.view = 'home';
    ui.scrollAnswer = false;
    renderApp();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  /* ————— Rendering: shell / home ————— */
  function renderApp() {
    audio.stop();
    if (ui.view === 'quiz' && !ui.session) ui.view = 'home';
    document.body.dataset.view = ui.view;
    const updateBar = document.getElementById('updateBar');
    if (updateBar) updateBar.hidden = !['settings','home'].includes(ui.view);
    updateChrome();
    let markup = '';
    if (ui.view === 'home') markup = renderHome();
    else if (ui.view === 'quiz') markup = renderQuiz();
    else if (ui.view === 'library') markup = browsing ? '<button class="button button-secondary" data-nav="library">返回词库中心</button>'+renderLibrary() : '';
    else if (ui.view === 'spelling') markup = renderSpelling();
    else if (ui.view === 'settings') markup = renderSettings();
    else if (ui.view === 'progress') markup = renderProgress();
    else markup = renderHome();
    main.innerHTML = markup;
    if (ui.view==='settings') {paintVoice(voice.state());updateStatus({});syncPanel?.refresh();classroom.refresh();}
    updateChrome();
    if (ui.view === 'library') {
      if(browsing) renderLibraryResults();
      else {main.insertAdjacentHTML('beforeend',trainingLinks());main.append(centerRoot);center.refresh();}
    }
    if (ui.view === 'quiz') {
      // Keep controls outside the transformed swipe card so fixed positioning
      // remains relative to the viewport, including in Android WebView.
      const controls = main.querySelector('.assess, .retry-row, .reveal-zone');
      if (controls) {
        controls.classList.add('study-controls');
        main.querySelector('.quiz-stage').after(controls);
      }
      attachSwipe();
      if (ui.scrollAnswer) {
        ui.scrollAnswer = false;
        requestAnimationFrame(() => {
          document.querySelector('.answer-panel')?.scrollIntoView({
            block: 'nearest',
            behavior: 'smooth',
          });
        });
      }
    }
    updateDocumentTitle();
  }

  function updateDocumentTitle() {
    const titles = {
      home: 'HydroVocab · 词汇学习',
      quiz: '学习中 · HydroVocab',
      library: '词库 · HydroVocab',
      spelling: '拼写 · HydroVocab',
      settings: '设置与存档 · HydroVocab',
      progress: '进度 · HydroVocab',
    };
    document.title = titles[ui.view] || titles.home;
  }

  function updateChrome() {
    document.querySelectorAll('.desktop-nav [data-nav], .bottom-nav [data-nav]').forEach((button) => {
      const active = ui.view === 'progress' ? 'settings' : ui.view === 'quiz' ? 'study' : ui.view;
      if (button.dataset.nav === active) {
        button.setAttribute('aria-current', 'page');
      } else {
        button.removeAttribute('aria-current');
      }
    });
    const streakChip = document.getElementById('streakChip');
    if (streakChip) {
      const streak = getStreakDays();
      if (streak > 0) {
        streakChip.hidden = false;
        streakChip.textContent = `连学 ${streak} 天`;
      } else {
        streakChip.hidden = true;
      }
    }
    const installChip = document.querySelector('.install-chip');
    if (installChip) installChip.hidden = ui.isStandalone;
    const offlineChip = document.getElementById('offlineChip');
    if (offlineChip) offlineChip.hidden = navigator.onLine;
  }

  function appFooter() {
    return `<footer class="app-footer">
      <span>HydroVocab v${APP_VERSION} · 词库 ${totalItems} 条</span>
      <span>数据来自课程笔记 · 进度仅保存在本机</span>
    </footer>`;
  }

  function reviewSummary() {
    const now=Date.now();
    const due=(pool,mode)=>schedule(pool,mode).dueItems(pool,now);
    const en=due(words,'en-zh'), zh=due(words,'zh-en'), spell=due(words,'spelling');
    const readSelf=due(readings,'en-zh'), readChoice=due(readings,'zh-en');
    const count=new Set([...en,...zh,...spell,...readSelf,...readChoice].map(i=>i.id)).size;
    return `<section class="panel panel-pad">
      <div class="panel-head"><div><h3>今日已到期 · ${count} 个词条</h3>
        <p>含逾期，同一词条只计一次。各方向分别复习。</p></div></div>
      <p>英译汉 ${en.length} · 汉译英 ${zh.length} · 拼写 ${spell.length}</p>
      <p class="storage-note">${examMode ? '考前突击已开启，可提前练习未到期的词。' : '开始练习时优先抽取已到期的词。'}</p>
      <div class="switch-row">
        <div class="switch-copy"><strong>考前突击</strong><span>仅改变抽题顺序，保留复习计划</span></div>
        <button type="button" class="switch" role="switch" aria-label="考前突击" aria-checked="${examMode}" data-action="exam"></button>
      </div>
      ${readings.length ? `<div class="panel-head"><div><h3>数字与公式读法 · ${readings.length} 条</h3>
      <p>读法自测到期 ${readSelf.length} · 选择题到期 ${readChoice.length}</p></div></div>
      <div class="mode-grid">
        <button type="button" class="button button-secondary" data-action="reading" data-mode="en-zh">看符号自测</button>
        <button type="button" class="button button-secondary" data-action="reading" data-mode="zh-en">选择英文读法</button>
      </div>` : ''}
    </section>`;
  }

  function renderHome() {
    const stats = getStats();
    const weakItems = getWeakItems(4);
    const session = ui.session;
    const canResume = Boolean(session && session.current && session.completed < session.target);
    const ringCircumference = 2 * Math.PI * 26;
    const ringOffset = ringCircumference * (1 - stats.goalPercent / 100);
    const todayBars = [0, 1, 2]
      .map((index) => {
        const threshold = ((index + 1) / 3) * 100;
        return `<i class="${stats.goalPercent >= threshold ? 'on' : ''}"></i>`;
      })
      .join('');
    const modeCards = `
      <div class="mode-grid">
        <button class="mode-card mode-card-primary" type="button" data-action="start" data-mode="en-zh">
          <span class="mode-top">
            <span class="mode-icon">${icon('layers', 23)}</span>
            <span class="mode-badge">主模式 · 常开</span>
          </span>
          <span class="mode-copy">
            <span class="mode-title">英译汉</span>
            <span class="mode-desc">随机出英文词或短语，先回忆中文，再揭晓释义、音标与课堂笔记。</span>
          </span>
          <span class="mode-arrow">${icon('arrowRight', 18)}</span>
        </button>
        <button class="mode-card" type="button" data-action="start" data-mode="zh-en">
          <span class="mode-top">
            <span class="mode-icon">${icon('target', 23)}</span>
            <span class="mode-badge">4 选 1</span>
          </span>
          <span class="mode-copy">
            <span class="mode-title">汉译英</span>
            <span class="mode-desc">给中文选英文，干扰项来自形近词与同主题术语，专治“看着眼熟”。</span>
          </span>
          <span class="mode-arrow">${icon('arrowRight', 18)}</span>
        </button>
      </div>`;

    const weakMarkup = weakItems.length
      ? `<div class="weak-list">${weakItems
          .map((item, index) => {
            const record = progress.items[item.id] || emptyRecord();
            return `<button class="weak-item" type="button" data-action="practice" data-id="${esc(item.id)}" data-mode="en-zh">
              <span class="weak-rank">${String(index + 1).padStart(2, '0')}</span>
              <span class="weak-copy">
                <span class="weak-en">${esc(item.en)}</span>
                <span class="weak-zh">${esc(item.zh)}</span>
              </span>
              <span class="weak-arrow">${icon('arrowUpRight', 16)}</span>
            </button>`;
          })
          .join('')}</div>`
      : `<p class="empty-line">还没有待强化词。先随便过一组，系统会自动把犹豫或答错的词排到前面。</p>`;

    const installBanner = ui.isStandalone
      ? ''
      : `<div class="install-banner">
          <span class="install-banner-icon">${icon('download', 20)}</span>
          <span class="install-banner-copy">
            <strong>${ui.isSingleFile ? '当前离线版' : '添加到主屏幕，断网继续背'}</strong>
            <span>${ui.isSingleFile ? '无需服务器，文件本身即可离线打开；进度保存在当前浏览器。' : '装成独立应用，打开更顺手，首次联网后离线可用。'}</span>
          </span>
          ${ui.isSingleFile ? '' : `<button class="button button-secondary button-small" type="button" data-action="install">安装</button>`}
        </div>`;

    return `<div class="page view">
      <section class="hero">
        <div class="hero-copy">
          <span class="eyebrow">档案 ${slot} · ${esc(bookName)}</span>
          <h1>今天，再记 <em>${settings.dailyGoal}</em> 个<br>词汇</h1>
          <p class="hero-desc">${MODES['en-zh'].instruction}。作答前不显示释义与解析，错词和犹豫词会优先回到你面前。</p>
          <div class="hero-actions">
            ${
              canResume
                ? `<button class="button button-primary" type="button" data-action="resume-quiz">${icon('bolt', 18)}继续本组 · ${session.completed}/${session.target}</button>`
                : `<button class="button button-primary" type="button" data-action="start" data-mode="en-zh">${icon('bolt', 18)}开始英译汉 · ${Math.min(words.length,SESSION_SIZE)} 词</button>`
            }
            <button class="button button-ghost" type="button" data-action="start" data-mode="zh-en">汉译英</button>
          </div>
        </div>
        <div class="hero-progress">
          <div class="ring" style="--ring-circumference:${ringCircumference}">
            <svg viewBox="0 0 66 66" aria-hidden="true">
              <circle class="ring-track" cx="33" cy="33" r="26"></circle>
              <circle class="ring-value" cx="33" cy="33" r="26"
                stroke-dasharray="${ringCircumference.toFixed(2)}"
                stroke-dashoffset="${ringOffset.toFixed(2)}"></circle>
            </svg>
            <span class="ring-label">${stats.goalPercent}%<small>今日目标</small></span>
          </div>
          <div class="hero-progress-copy">
            <strong>今日已练 ${stats.todayCount} / ${settings.dailyGoal} 词</strong>
            <span>每组 ${Math.min(words.length,SESSION_SIZE)} 词 · 约 4 分钟</span>
            <div class="hero-bars" aria-hidden="true">${todayBars}</div>
          </div>
        </div>
      </section>

      ${trainingLinks()}
      <section class="stats-strip" aria-label="学习概览">
        <div class="stat-card" style="--tone:#7c3aed">
          <div class="stat-label">已复习</div>
          <div class="stat-value">${stats.seen}<small>/${totalItems}</small></div>
          <div class="stat-note">至少看过一次</div>
        </div>
        <div class="stat-card" style="--tone:#de6b86">
          <div class="stat-label">待强化</div>
          <div class="stat-value">${stats.weak}<small>词</small></div>
          <div class="stat-note">先清这些更稳</div>
        </div>
        <div class="stat-card" style="--tone:#2e9e7e">
          <div class="stat-label">已掌握</div>
          <div class="stat-value">${stats.mastered}<small>词</small></div>
          <div class="stat-note">连续答对会升级</div>
        </div>
        <div class="stat-card" style="--tone:#b7791f">
          <div class="stat-label">连续学习</div>
          <div class="stat-value">${stats.streak}<small>天</small></div>
          <div class="stat-note">今天也算一天</div>
        </div>
      </section>

      <section class="page-section">
        <div class="section-head">
          <div>
            <span class="eyebrow">Choose a mode</span>
            <h2>今天练哪一种？</h2>
          </div>
          <span class="section-hint">每组 ${Math.min(words.length,SESSION_SIZE)} 词</span>
        </div>
        ${modeCards}
      </section>
      ${reviewSummary()}

      <div class="quick-grid">
        <section class="panel panel-pad">
          <div class="panel-head">
            <div>
              <h3>今日目标</h3>
              <p>按 3 天突击节奏，建议每天 ${settings.dailyGoal} 词</p>
            </div>
            <div class="segmented" role="group" aria-label="每日目标词数">
              ${GOAL_OPTIONS.map(
                (goal) =>
                  `<button type="button" data-action="set-goal" data-value="${goal}" aria-pressed="${settings.dailyGoal === goal}">${goal}</button>`,
              ).join('')}
            </div>
          </div>
          <div class="goal-progress" aria-hidden="true"><span style="width:${stats.goalPercent}%"></span></div>
          <div class="goal-meta">
            <span>已完成 ${stats.todayCount} 词</span>
            <span>${stats.goalPercent >= 100 ? '今日目标已完成，稳！' : `还差 ${Math.max(settings.dailyGoal - stats.todayCount, 0)} 词`}</span>
          </div>
        </section>

        <section class="panel panel-pad">
          <div class="panel-head">
            <div>
              <h3>出词策略</h3>
              <p>随机出词，但把注意力放在薄弱项</p>
            </div>
          </div>
          <div class="switch-row">
            <div class="switch-copy">
              <strong>错词优先</strong>
              <span>开启后，在当前候选词中约有 65% 的机会优先抽取待强化词。</span>
            </div>
            <button class="switch" type="button" role="switch" aria-checked="${settings.wrongBoost}" data-action="toggle-boost" aria-label="错词优先"></button>
          </div>
        </section>
      </div>

      <section class="page-section">
        <div class="section-head">
          <div>
            <span class="eyebrow">Focus list</span>
            <h2>优先复习</h2>
          </div>
          <button class="text-button" type="button" data-action="goto-weak">查看全部</button>
        </div>
        <div class="panel panel-pad">${weakMarkup}</div>
      </section>

      ${installBanner}

      <section class="exam-strip" ${builtinBook?"":"hidden"}>
        <span class="eyebrow">考试构成 · 第 13 页</span>
        <p><strong>成绩构成</strong> · ${esc(DATA.meta.exam.composition || '平时成绩 45%；期末成绩 55%')}</p>
        <p>${esc(DATA.meta.exam.scope || '英译汉、汉译英、句子与段落翻译、英文简答和看图描述。')}</p>
      </section>

      ${appFooter()}
    </div>`;
  }

  /* ————— Rendering: quiz ————— */
  function renderQuiz() {
    const session = ui.session;
    if (!session) return renderHome();
    if (session.completed >= session.target) return renderComplete();
    if (!session.current) prepareCurrent();
    const item = currentItem();
    if (!item) return renderHome();

    const current = session.current;
    const mode = session.mode;
    const modeMeta = session.reading ? {label:'数字与公式',short:mode==='en-zh'?'自测':'选择'} : MODES[mode];
    const isReading = item.kind === 'reading';
    const percent = Math.round((session.completed / session.target) * 100);
    const prompt = mode === 'en-zh' ? item.en : isReading ? item.en : item.zh;
    let promptClass = '';
    if (prompt.length > 32) promptClass = 'long';
    else if (prompt.length > 16) promptClass = 'medium';
    if (mode === 'zh-en') promptClass += ' zh';
    if (isReading && mode === 'zh-en') promptClass += ' symbol';

    const optionsBlock =
      mode === 'zh-en'
        ? renderOptions(current)
        : current.revealed
          ? ''
          : `<div class="reveal-zone">
              <div style="display:flex;align-items:center;gap:8px">
                <button class="reveal-button" style="flex:1" type="button" data-action="reveal">${icon('spark', 17)} 显示答案</button>
                ${isReading ? '' : audioButton(item)}
              </div>
              <span class="reveal-caption">先在心里作答，再点开；不会提前泄露中文释义</span>
              <span class="swipe-hint">也可以轻点卡片，或向左轻扫</span>
            </div>`;

    const answerBlock = current.revealed ? renderAnswerPanel(item, mode, current) : '';
    const hint = current.revealed
      ? '答案已揭晓 · 请查看下方反馈'
      : mode === 'en-zh'
        ? isReading
          ? '这个符号 / 数字，英文怎么读？'
          : '先回忆中文释义，再显示答案'
        : isReading
          ? '选择这个符号对应的英文读法'
          : modeMeta.instruction;

    return `<div class="quiz-page view">
      <div class="quiz-topline">
        <button class="quiz-back" type="button" data-action="quiz-exit">${icon('chevronLeft', 19)}退出</button>
        <div class="quiz-session-bar">
          <div class="quiz-session-meta">
            <span>${modeMeta.label} · ${modeMeta.short}</span>
            <strong>${session.completed + 1} / ${session.target}</strong>
          </div>
          <div class="quiz-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${session.target}" aria-valuenow="${session.completed}" aria-label="本组进度">
            <span style="width:${percent}%"></span>
          </div>
        </div>
        <button class="quiz-skip" type="button" data-action="quiz-skip" ${needsRetry(current) ? "disabled" : ""}>换一词</button>
      </div>

      <div class="quiz-stage">
        <article class="quiz-card" id="quizCard">
          <div class="quiz-card-inner">
            <div class="quiz-card-head">
              <span class="quiz-mode-badge">${mode === 'en-zh' ? icon('layers', 13) : icon('target', 13)}${modeMeta.label}</span>
              <span class="quiz-kind">${kindLabel(item.kind)}${isReading ? ' · 读法' : ''}</span>
            </div>
            <p class="quiz-hint">${hint}</p>
            <div class="quiz-prompt-wrap">
              <div class="quiz-prompt ${promptClass}" lang="${mode === 'en-zh' || isReading ? 'en' : 'zh-CN'}">${esc(prompt)}</div>
              ${
                mode === 'en-zh'
                  ? phoneticMarkup(item, 'quiz')
                  : `<span class="quiz-subtle-pos">${esc(item.pos || '词条')}</span>`
              }
            </div>
            ${optionsBlock}
            ${answerBlock}
          </div>
        </article>
      </div>

      <div class="quiz-footnote">
        ${
          needsRetry(current) ? '<span>首次错误已记录，请重答</span>' :
          current.event?.firstAttemptCorrect===false ? '<span>纠错完成 · 本次不增加掌握度</span>' :
          session.current.revealed
            ? '<span>左滑换一词</span><span>·</span><span><kbd>1</kbd> 不认识 <kbd>2</kbd> 模糊 <kbd>3</kbd> 认识</span>'
            : mode === 'zh-en'
              ? '<span>点选 <kbd>A</kbd>–<kbd>D</kbd> 或按 <kbd>1</kbd>–<kbd>4</kbd> 作答</span>'
              : '<span>轻点卡片或按 <kbd>空格</kbd> 显示答案</span>'
        }
        <span>·</span>
        <span>${examMode ? '考前突击' : '到期优先'}${settings.wrongBoost ? ' · 错词优先' : ''}</span>
      </div>
    </div>`;
  }

  function renderOptions(current) {
    const locked = current.selected !== null;
    return `<div class="options" role="group" aria-label="英文选项">
      ${current.options
        .map((option, index) => {
          let className = 'option';
          let mark = '';
          if (locked) {
            if (option.correct) {
              className += ' correct';
              mark = icon('check', 18);
            } else if (current.selected === index) {
              className += ' wrong';
              mark = icon('x', 18);
            } else {
              className += ' muted';
            }
          }
          return `<button class="${className}" type="button" data-action="choose" data-index="${index}" ${locked ? 'disabled' : ''} aria-label="选项 ${LETTERS[index]}，${esc(option.text)}">
            <span class="option-key">${LETTERS[index]}</span>
            <span class="option-text">${esc(option.text)}</span>
            <span class="option-mark">${mark}</span>
          </button>`;
        })
        .join('')}
    </div>`;
  }

  function renderAnswerPanel(item, mode, current) {
    const isReading = item.kind === 'reading';
    const selected = current.selected;
    const answerCorrect =
      selected !== null && current.options[selected] && current.options[selected].correct;
    const resultPill =
      mode === 'zh-en' && selected !== null
        ? `<span class="result-pill ${answerCorrect ? 'correct' : 'wrong'}">${answerCorrect ? icon('check', 12) : icon('x', 12)}${answerCorrect ? '回答正确' : '再记一次'}</span>`
        : '';
    const flagTags = (item.flags || [])
      .map((flag) =>
        flag === 'verify'
          ? '<span class="tag tag-warn">待核对</span>'
          : '<span class="tag tag-good">拼写已更正</span>',
      )
      .join('');
    const sectionTag = `<span class="tag tag-section">${esc(
      (item.sections && item.sections[0] && item.sections[0].title) || item.sectionTitle || '课程词条',
    )}</span>`;
    const notes = item.notes && item.notes.length
      ? `<div class="answer-analysis">
          <h4>课堂笔记 / 解析</h4>
          <ul class="note-list">${item.notes.map((note) => `<li>${esc(note)}</li>`).join('')}</ul>
        </div>`
      : `<div class="answer-analysis">
          <h4>课堂笔记 / 解析</h4>
          <p class="no-example">原资料中没有额外解析。</p>
        </div>`;
    const examples = item.examples && item.examples.length
      ? `<div class="answer-analysis">
          <h4>例句（来自原资料）</h4>
          ${item.examples.map((example) => `<div class="example">${esc(example)}</div>`).join('')}
        </div>`
      : `<div class="answer-analysis">
          <h4>例句</h4>
          <p class="no-example">原资料未提供例句，应用不自动生成。</p>
        </div>`;
    const confusables = (item.confusables || [])
      .map((id) => ITEMS_BY_ID.get(id))
      .filter(Boolean)
      .slice(0, 4);
    const confusableBlock = confusables.length
      ? `<div class="answer-analysis">
          <h4>易混 / 形近</h4>
          <div class="confusable-chips">${confusables
            .map((other) => `<span class="confusable-chip">${esc(other.en)}</span>`)
            .join('')}</div>
        </div>`
      : '';

    const phonetic = item.phonetic
      ? `<div class="answer-phonetic">${esc(item.phonetic)}</div>`
      : '<div class="answer-phonetic is-empty">音标暂缺 · 原资料未提供</div>';

    let answerMain;
    if (isReading) {
      answerMain = `<div class="answer-en">${esc(item.en)}</div>
        <div class="answer-main">${esc(item.zh)}</div>
        <div class="answer-phonetic is-empty">符号 / 数字读法条目，无独立音标</div>`;
    } else if (mode === 'en-zh') {
      answerMain = `<div class="answer-main">${esc(item.zh)}</div>
        <div class="answer-en" lang="en">${esc(item.en)}</div>
        ${phonetic}`;
    } else {
      answerMain = `<div class="answer-en" lang="en">${esc(item.en)}</div>
        ${phonetic}
        <div class="answer-main">${esc(item.zh)}</div>`;
    }

    return `<section class="answer-panel" aria-label="答案与解析">
      <div class="answer-head">
        <span class="answer-label">${mode === 'en-zh' ? (isReading ? '英文读法' : '中文释义') : '正确答案'}</span>
        ${resultPill}
      </div>
      ${answerMain}
      <div class="answer-pos">
        <span class="tag tag-pos">${esc(item.pos || '词条')}</span>
        ${sectionTag}
        ${flagTags}
      </div>
      ${needsRetry(current)
        ? `<div class="retry-row" style="display:flex;align-items:center;gap:8px">
            <button class="button button-primary" style="flex:1;margin:0" data-action="retry">查看后重答</button>
            ${audioButton(item)}</div>`
        : renderAssess(item,current.event?.firstAttemptCorrect===false)}
      ${notes}
      ${examples}
        ${renderClozeDetails(item,allIds)}
      ${confusableBlock}
      <p class="answer-footnote">释义与笔记来自课程资料；音标仅在可查的离线词典数据中补充，缺失时不臆造。</p>
    </section>`;
  }

  function renderAssess(item,corrected) {
    return `<div class="assess">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <p class="assess-title">${corrected ? '已纠错，本次不加分' : '按真实掌握情况自评'}</p>
        ${audioButton(item)}
      </div>
      <div class="assess-buttons">
        <button class="rate-btn" type="button" data-action="rate" data-rate="unknown">
          <span class="rate-icon">×</span>
          <span>不认识</span>
          <small>重点复习</small>
        </button>
        <button class="rate-btn" type="button" data-action="rate" data-rate="fuzzy">
          <span class="rate-icon">≈</span>
          <span>模糊</span>
          <small>多见几次</small>
        </button>
        <button class="rate-btn" type="button" data-action="rate" data-rate="known" ${corrected ? "disabled" : ""}>
          <span class="rate-icon">✓</span>
          <span>认识</span>
          <small>降低频率</small>
        </button>
      </div>
    </div>`;
  }

  function renderComplete() {
    const session = ui.session;
    const seconds = Math.max(1, Math.round((Date.now() - session.startedAt) / 1000));
    const minutes = Math.max(1, Math.ceil(seconds / 60));
    const wrongItems = uniqueBy(
      session.wrongIds.map((id) => ITEMS_BY_ID.get(id)).filter(Boolean),
      (item) => item.id,
    );
    const fromLibrary = session.from === 'library';
    return `<div class="quiz-page view">
      <div class="quiz-topline">
        <button class="quiz-back" type="button" data-action="quiz-exit">${icon('chevronLeft', 19)}退出</button>
        <div class="quiz-session-bar">
          <div class="quiz-session-meta"><span>本组完成</span><strong>${session.completed} / ${session.target}</strong></div>
          <div class="quiz-progress-track"><span style="width:100%"></span></div>
        </div>
        <span></span>
      </div>
      <section class="complete-card">
        <div class="complete-hero">
          <span class="complete-icon">${icon('trophy', 30)}</span>
          <h1>这一组拿下了</h1>
          <p>约 ${minutes} 分钟 · ${session.reading ? '数字与公式读法' : MODES[session.mode].label} · ${ui.storageOK ? "数据已保存" : "保存失败，请导出进度"}</p>
        </div>
        <div class="complete-stats">
          <div class="complete-stat"><strong>${session.ratings.known}</strong><span>认识</span></div>
          <div class="complete-stat"><strong>${session.ratings.fuzzy}</strong><span>模糊</span></div>
          <div class="complete-stat"><strong>${session.ratings.unknown}</strong><span>不认识</span></div>
        </div>
        <div class="complete-body">
          <div class="section-head" style="padding:0">
            <div><h3 style="font-size:15px;font-weight:800">本组需要回看</h3><p>${wrongItems.length ? '这些词会优先出现在后续复习中。' : '没有标记为问题，继续保持。'}</p></div>
          </div>
          ${
            wrongItems.length
              ? `<div class="missed-list">${wrongItems
                  .slice(0, 6)
                  .map(
                    (item) =>
                      `<div class="missed-row"><div><strong>${esc(item.en)}</strong><span>${esc(item.zh)}</span></div><span class="tag ${statusOf(item).id === 'mastered' ? 'tag-good' : 'tag-warn'}">${statusOf(item).label}</span></div>`,
                  )
                  .join('')}</div>`
              : ''
          }
          <div class="complete-actions">
            <button class="button button-primary" type="button" data-action="restart-quiz">${icon('bolt', 18)}再来一组</button>
            <button class="button button-secondary" type="button" data-nav="${fromLibrary ? 'library' : 'home'}">${fromLibrary ? '回词库' : '回首页'}</button>
            <button class="button button-secondary" type="button" data-action="goto-weak">看错词</button>
          </div>
          <button class="complete-back" type="button" data-action="quiz-exit">先休息一下</button>
        </div>
      </section>
      ${appFooter()}
    </div>`;
  }

  /* ————— Rendering: library ————— */
  function renderLibrary() {
    const stats = getStats();
    return `<div class="library-page view">
      <section class="library-hero">
        <h1>${esc(bookName)}</h1>
        <p>共 ${totalItems} 条 · 支持中英文搜索，点开可看音标、释义与课堂笔记</p>
        <div class="library-hero-stats">
          <div><strong>${stats.seen}</strong><span>已复习</span></div>
          <div><strong>${stats.weak}</strong><span>待强化</span></div>
          <div><strong>${stats.mastered}</strong><span>已掌握</span></div>
        </div>
      </section>

      <div class="search-box">
        ${icon('search', 18)}
        <input id="libSearch" type="search" inputmode="search" autocomplete="off" spellcheck="false"
          placeholder="搜索英文、中文、笔记或音标" value="${esc(ui.library.query)}" aria-label="搜索词库">
        <button class="search-clear" type="button" data-action="clear-search" aria-label="清空搜索" ${ui.library.query ? '' : 'hidden'}>×</button>
      </div>

      <div class="filter-row" role="group" aria-label="按学习状态筛选">
        ${FILTERS.map((filter) => {
          const counts = getFilterCounts();
          return `<button class="filter-chip" type="button" data-filter="${filter.id}" aria-pressed="${ui.library.filter === filter.id}">${filter.label}<small>${counts[filter.id]}</small></button>`;
        }).join('')}
      </div>

      <div class="library-tools">
        <span class="library-count" id="libraryCount"></span>
        <select class="section-select" id="sectionSelect" aria-label="按课程章节筛选">
          <option value="all">全部章节</option>
          ${SECTIONS.map(
            (section) =>
              `<option value="${esc(section.id)}" ${ui.library.section === section.id ? 'selected' : ''}>${esc(shortSectionTitle(section.title))}</option>`,
          ).join('')}
        </select>
      </div>

      <div class="library-sections" id="libraryResults"></div>
      ${appFooter()}
    </div>`;
  }

  function shortSectionTitle(title) {
    return String(title || '')
      .replace(/[（(]第[^）)]*[）)]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function filterItems() {
    const query = ui.library.query.trim().toLowerCase();
    const filter = ui.library.filter;
    return ITEMS.filter((item) => {
      if (ui.library.section !== 'all') {
        if (!(item.sections || []).some((section) => section.id === ui.library.section)) {
          return false;
        }
      }
      if (filter !== 'all') {
        if (filter === 'new' && statusOf(item).id !== 'new') return false;
        if (filter === 'weak' && !isWeak(item)) return false;
        if (filter === 'mastered' && statusOf(item).id !== 'mastered') return false;
        if (filter === 'flagged' && !(item.flags || []).includes('verify')) return false;
      }
      if (!query) return true;
      const haystack = [
        item.en,
        item.zh,
        item.pos,
        item.phonetic,
        item.group,
        item.notes.join(' '),
        (item.sections || []).map((section) => section.title).join(' '),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }

  function getFilterCounts() {
    const counts = { all: totalItems, new: 0, weak: 0, mastered: 0, flagged: 0 };
    for (const item of ITEMS) {
      if (statusOf(item).id === 'new') counts.new += 1;
      if (isWeak(item)) counts.weak += 1;
      if (statusOf(item).id === 'mastered') counts.mastered += 1;
      if ((item.flags || []).includes('verify')) counts.flagged += 1;
    }
    return counts;
  }

  function renderLibraryResults() {
    audio.stop();
    const container = document.getElementById('libraryResults');
    const countEl = document.getElementById('libraryCount');
    const clearButton = document.querySelector('.search-clear');
    if (clearButton) clearButton.hidden = !ui.library.query;
    if (!container) {
      renderApp();
      return;
    }
    const items = filterItems();
    if (countEl) countEl.innerHTML = `显示 <strong>${items.length}</strong> / ${totalItems} 条`;
    if (!items.length) {
      container.innerHTML = `<div class="panel empty-state">
        ${icon('search', 33)}
        <strong>没有找到匹配词条</strong>
        <p>试试英文拼写、中文关键词，或清空筛选条件。</p>
        <button class="button button-soft button-small" type="button" data-action="clear-filters">清空筛选</button>
      </div>`;
      return;
    }
    if (ui.library.section !== 'all') {
      const section = sectionById.get(ui.library.section);
      const title = section ? section.title : '筛选结果';
      container.innerHTML = `<section class="library-section">
        <div class="library-section-head"><h3>${esc(title)}</h3><span>${items.length} 条</span></div>
        ${items.map((item) => renderWordRow(item)).join('')}
      </section>`;
      return;
    }
    const groups = SECTIONS.map((section) => ({
      section,
      items: items.filter((item) => item.sectionId === section.id),
    })).filter((group) => group.items.length > 0);
    container.innerHTML = groups
      .map(
        (group) => `<section class="library-section">
          <div class="library-section-head"><h3>${esc(shortSectionTitle(group.section.title))}</h3><span>${group.items.length} 条</span></div>
          ${group.items.map((item) => renderWordRow(item)).join('')}
        </section>`,
      )
      .join('');
  }

  function renderWordRow(item) {
    const status = statusOf(item);
    const isOpen = ui.library.expanded === item.id;
    const flags = (item.flags || [])
      .map((flag) =>
        flag === 'verify'
          ? '<span class="mini-tag warn">待核对</span>'
          : '<span class="mini-tag">已更正</span>',
      )
      .join('');
    return `<article class="word-row ${isOpen ? 'open' : ''}">
      <button class="word-row-main" type="button" data-action="toggle-word" data-id="${esc(item.id)}" aria-expanded="${isOpen}">
        <span class="word-main-copy">
          <span class="word-en-line">
            <span class="word-en">${esc(item.en)}</span>
            ${item.phonetic ? `<span class="word-phonetic">${esc(item.phonetic)}</span>` : ''}
          </span>
          <span class="word-zh">${esc(item.zh)}</span>
          <span class="word-meta">
            <span class="mini-tag">${esc(item.pos || '词条')}</span>
            ${kindTag(item.kind)}
            <span class="mini-tag ${status.id}">${esc(status.label)}</span>
            ${flags}
          </span>
        </span>
        <span class="word-chevron">${icon('chevronDown', 17)}</span>
      </button>
      ${isOpen ? renderWordDetail(item) : ''}
    </article>`;
  }

  function renderWordDetail(item) {
    const notes = item.notes.length
      ? `<ul class="note-list">${item.notes.map((note) => `<li>${esc(note)}</li>`).join('')}</ul>`
      : '<p style="color:var(--muted);font-size:11px">原资料没有额外笔记。</p>';
    const examples = item.examples.length
      ? item.examples.map((example) => `<div class="example">${esc(example)}</div>`).join('')
      : '<p style="color:var(--muted-2);font-size:10.5px">原资料未提供例句，应用不自动生成。</p>';
    const sections = (item.sections || [])
      .map((section) => `<span class="mini-tag">${esc(shortSectionTitle(section.title))}</span>`)
      .join('');
    const confusables = (item.confusables || [])
      .map((id) => ITEMS_BY_ID.get(id))
      .filter(Boolean)
      .slice(0, 5)
      .map((other) => `<button class="confusable-chip" type="button" data-action="jump-word" data-id="${esc(other.id)}">${esc(other.en)}</button>`)
      .join('');
    return `<div class="word-detail">
      <div class="word-detail-inner">
        <div class="word-detail-section">
          <div class="word-detail-label">音标与发音</div>
          ${audioButton(item)}
          <p>${item.phonetic ? esc(item.phonetic) : '原资料未提供，未自动生成。'}</p>
        </div>
        <div class="word-detail-section">
          <div class="word-detail-label">课堂笔记 / 解析</div>
          ${notes}
        </div>
        <div class="word-detail-section">
          <div class="word-detail-label">例句</div>
          ${examples}
        ${renderClozeDetails(item,allIds)}
        </div>
        <div class="word-detail-section">
          <div class="word-detail-label">所属章节</div>
          <div class="confusable-chips">${sections}</div>
        </div>
        ${
          confusables
            ? `<div class="word-detail-section"><div class="word-detail-label">易混 / 形近</div><div class="confusable-chips">${confusables}</div></div>`
            : ''
        }
        <div class="word-detail-actions">
          <button class="button button-primary button-small" type="button" data-action="practice" data-id="${esc(item.id)}" data-mode="en-zh">${item.kind==='reading'?'看符号自测':'英译汉练习'}</button>
          <button class="button button-secondary button-small" type="button" data-action="practice" data-id="${esc(item.id)}" data-mode="zh-en">${item.kind==='reading'?'选择英文读法':'汉译英练习'}</button>
        </div>
      </div>
    </div>`;
  }

  /* ————— Rendering: progress ————— */
  function renderSpelling() {
    if(!words.length)return '<button class="button button-secondary" data-nav="library">当前范围无单词，返回词库中心</button>';
    const {item,index,total,answer:spellingAnswer,result} = spelling.current();
    if (!item) return '<p>暂无可练习的单词。</p>';
    const spellingChecked = !!result, right = result?.right;
    const letters = result?.letters.map(c=>c.wrong ? `<mark>${esc(c.text)}</mark>` : esc(c.text)).join('');
    const state=progress.items[item.id];
    const due=state?.fsrs?.spelling?.nextReviewAt;
    return `<section class="view panel panel-pad dictation">
      <div class="panel-head"><h1>拼写练习</h1><span class="mini-tag">${index} / ${total}</span></div>
      <p>${esc(item.pos || kindLabel(item.kind))} · 看中文写英文</p>
      <h2>${esc(item.zh)}</h2>
      <form id="dictate">
        <input aria-label="英文拼写" lang="en" enterkeyhint="done" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" required maxlength="256" placeholder="输入英文" value="${esc(spellingAnswer)}" ${spellingChecked ? 'readonly' : ''}>
        <div role="status">${spellingChecked ? (right ? '拼写正确' : `<b>再看一下</b><div lang="en">${letters}</div>正确拼写 · ${esc(item.en)}`) : '忽略大小写和首尾空格'}</div>
        <button class="button button-primary" type="submit">${spellingChecked ? '下一个' : '检查拼写'}</button>
        ${spellingChecked && !right ? '<button class="button button-secondary" type="button" data-action="spell-retry">重拼本词（不重复计分）</button>' : ''}
      </form>
      ${spellingChecked ? audioButton(item) : ''}
      <p>${spellingSummary(scopedProgress())} · 本词掌握度 ${state?.mastery.spelling ?? 0}/5</p>
      <p>${!ui.storageOK ? '写入失败，请导出进度' : due ? '下次拼写复习 · '+new Date(due).toLocaleString('zh-CN') : '首次提交后安排复习'}</p>
    </section>`;
  }

  function renderProgress() {
    const stats = getStats();
    const ringCircumference = 2 * Math.PI * 30;
    const ringOffset = ringCircumference * (1 - stats.masteryPercent / 100);
    const activity = getActivity();
    const maxActivity = Math.max(...activity.map((day) => day.count), 1);
    const buckets = getMasteryBuckets();
    const plan = getPlanSteps(stats);

    return `<div class="progress-page view">
      <section class="progress-hero">
        <div class="progress-hero-top">
          <div>
            <h1>你的 3 天冲刺</h1>
            <p>把“看过”变成“能认出来”，薄弱词会自己浮上来。</p>
          </div>
          <div class="progress-big-ring">
            <svg viewBox="0 0 78 78" aria-hidden="true">
              <defs>
                <linearGradient id="ringGradient" x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0" stop-color="#b879ff"></stop>
                  <stop offset="1" stop-color="#5b21b6"></stop>
                </linearGradient>
              </defs>
              <circle class="ring-track" cx="39" cy="39" r="30"></circle>
              <circle class="ring-value" cx="39" cy="39" r="30"
                stroke-dasharray="${ringCircumference.toFixed(2)}"
                stroke-dashoffset="${ringOffset.toFixed(2)}"></circle>
            </svg>
            <span class="ring-label" style="color:var(--primary-deep)">${stats.masteryPercent}%<small style="color:var(--muted)">掌握度</small></span>
          </div>
        </div>
        <div class="progress-stats">
          <div class="progress-stat"><strong>${stats.seen}<small style="font-size:10px;color:var(--muted)">/${totalItems}</small></strong><span>已复习词条</span></div>
          <div class="progress-stat"><strong>${stats.weak}</strong><span>待强化词条</span></div>
          <div class="progress-stat"><strong>${stats.mastered}</strong><span>已掌握词条</span></div>
          <div class="progress-stat"><strong>${stats.streak}</strong><span>连续学习天数</span></div>
        </div>
      </section>

      <div class="progress-grid">
        <section class="panel panel-pad">
          <div class="panel-head">
            <div><h3>冲刺路线</h3><p>从过词到错词强化，再到全量自测</p></div>
            <span class="mini-tag">3 天</span>
          </div>
          <div class="plan-list">
            ${plan
              .map(
                (step) => `<div class="plan-step ${step.state}">
                  <span class="plan-index">${step.state === 'done' ? icon('check', 14) : step.day}</span>
                  <span class="plan-copy"><strong>${step.title}</strong><span>${step.detail}</span></span>
                  <span class="plan-status">${step.state === 'done' ? '已完成' : step.state === 'active' ? '进行中' : '待开始'}</span>
                </div>`,
              )
              .join('')}
          </div>
        </section>

        <section class="panel panel-pad">
          <div class="panel-head">
            <div><h3>近 7 天练习</h3><p>按反馈次数统计</p></div>
            <span class="mini-tag">${scopedProgress().history.length} 次</span>
          </div>
          <div class="chart" aria-label="近七天学习次数图表">
            ${activity
              .map(
                (day) => `<div class="chart-day ${day.today ? 'today' : ''}">
                  <span class="chart-value">${day.count || ''}</span>
                  <div class="chart-bar-wrap"><span class="chart-bar" style="height:${Math.max(5, Math.round((day.count / maxActivity) * 100))}%"></span></div>
                  <span class="chart-label">${day.label}</span>
                </div>`,
              )
              .join('')}
          </div>
        </section>
      </div>

      <section class="panel panel-pad">
        <div class="panel-head">
          <div><h3>掌握度分布</h3><p>“认识”会升级，“模糊 / 不认识”会降级</p></div>
          <span class="mini-tag">${stats.masteryPercent}%</span>
        </div>
        <p class="storage-note">自评熟悉度 ${stats.familiarity}（认识占比）<br>选择题首次正确率 ${stats.accuracy}（${stats.correct}/${stats.attempts}）<br>${spellingSummary(scopedProgress())}<br>英译汉已掌握 ${stats.en} 词 · 汉译英已掌握 ${stats.zh} 词<br>综合掌握按两方向较低等级计算，均达 4 级算已掌握。</p>
        <div class="mastery-bars">
          ${buckets
            .map(
              (bucket) => `<div class="mastery-row">
                <span>${bucket.label}</span>
                <div class="mastery-track"><i style="width:${Math.round((bucket.value / Math.max(1,totalItems)) * 100)}%"></i></div>
                <b>${bucket.value}</b>
              </div>`,
            )
            .join('')}
        </div>
        <div class="mastery-legend"><span>未开始</span><span>越靠右越稳</span><span>${totalItems} 词</span></div>
      </section>

      <button class="button button-secondary" data-nav="settings">设置与存档</button>
      ${appFooter()}
    </div>`;
  }

  function updateStatus(fields){
    Object.assign(updates,fields);
    const output=document.getElementById('software-status');
    if(!output)return;
    output.textContent=[
      '本机 APK '+updates.apk+' · 前端 '+APP_VERSION,
      updates.latest?'线上 APK '+updates.latest+' · 前端 '+updates.web:'',
      updates.host?'已验证线路 '+updates.host:'',
      updates.time?'上次检查 '+updates.time:'',
      updates.status
    ].filter(Boolean).join('\n');
    document.getElementById('software-check').disabled=updates.busy;
  }

  async function checkSoftware(){
    if(!updater||updates.busy)return;
    if(!ui.storageOK||store.report().conflict)return updateStatus({status:'请先导出并核对本地存档'});
    updateStatus({busy:true,status:'正在检查更新…',host:'',web:'',latest:''});
    try{
      const result=await updater.check();
      const labels={
        current:'已是最新版本',disabled:'当前安装包未配置更新公钥',
        offline:'更新检查失败，继续使用本地资源',
        'apk-required':'发现新版 APK，请下载后覆盖安装，下载进度见系统通知',
        'web-available':'发现前端更新，暂未下载成功，请重试',
        'web-staged':'补丁已验证，点击下方按钮应用更新',
        'vocabulary-updated':'内置词库已更新，下次打开生效'
      };
      updateStatus({status:labels[result.state]||'更新检查未完成'});
      offerUpdate(result);
    }catch{updateStatus({status:'检查失败，继续使用本地资源'});}
    finally{updateStatus({busy:false,time:new Date().toLocaleString('zh-CN')});}
  }

  function renderSettings() {
    const state = store.report();
    const saved = state.lastBackupAt ? new Date(state.lastBackupAt).toLocaleString('zh-CN') : '暂无';
    const storeNote = ui.storageOK ? '学习进度保存在本机。换设备或卸载前，请导出 JSON 备份。'
      : '存储异常，请先导出备份并核对进度。';
    return `<div class="progress-page view">
      <section class="panel panel-pad">
        <div class="panel-head"><h1>设置与存档</h1><button class="button button-secondary" data-nav="progress">学习进度</button></div>
        <button class="button button-primary" data-action="import-book">导入词库</button><p>当前档案已学 ${state.studied} 词 · 当前范围 ${totalItems} 词</p>
        <p>上次自动备份 · ${esc(saved)}</p>
      </section>
      <section class="panel panel-pad">
        <h3>当前本地档案 ${slot}</h3>
        <p>1 号保留原进度与 GitHub 配置。其他档案仅保存在本机，请定期导出。切换无需密码，请勿与陌生人共用设备。</p>
        <div class="modal-actions">
          <select id="local-slot" aria-label="选择本地档案" style="min-height:48px;background:var(--surface);color:var(--ink)">
            ${Array.from({length:100},(_,i)=>`<option value="${i+1}" ${i+1===slot?'selected':''}>档案 ${i+1}</option>`).join('')}
          </select>
          <button class="button button-secondary" data-action="switch-slot">切换档案</button>
        </div>
      </section>
      ${updater?`<section class="panel panel-pad">
        <div class="panel-head"><h3>软件更新</h3></div>
        <p id="software-status" role="status" style="white-space:pre-line;overflow-wrap:anywhere"></p>
        <button id="software-check" class="button button-primary" style="min-height:48px" data-action="check-software">检查软件更新</button>
        <details><summary style="padding:14px 0">${esc(APP_VERSION)} 前端更新日志</summary>
          <p>设置中新增中英文离线语音包。可直接下载或从本地安装，断网后可用于单词发音和磨耳朵。锁屏播放仍受系统限制。</p>
          <p>161 个水文词条均可练习语境挖空，部分词条补充了熟词僻义与易混辨析。保留 13 个数字与公式读法。</p>
        </details>
        <button class="button button-secondary" style="min-height:48px" data-action="check-books">检查词库更新</button>
      </section>`:''}
      <section class="panel panel-pad">
        <div class="panel-head"><h3>离线语音</h3></div>
        <p id="voice-status" role="status"></p>
        <p class="storage-note">英语和普通话 · 约 12 MB。首次下载需联网，之后优先使用本机语音包。朗读内容不上传。</p>
        <button class="button button-primary" id="voice-install" data-action="voice-install">下载中英文离线包</button>
        <div class="modal-actions">
          <button class="button button-secondary" data-action="voice-test" data-voice-test="en-US">英语试听</button>
          <button class="button button-secondary" data-action="voice-test" data-voice-test="zh-CN">中文试听</button>
        </div>
        <button class="button button-secondary" id="voice-import" data-action="voice-import">从本地文件安装</button>
        <input type="file" hidden id="voice-file" accept=".tgz,.gz,application/gzip,application/octet-stream">
        <details><summary style="padding:14px 0">手动下载及开源说明</summary>
          <p>请用浏览器下载原包，无需解压。安装时会校验内容。</p>
          <a href="https://registry.npmjs.org/@echogarden/espeak-ng-emscripten/-/espeak-ng-emscripten-0.3.5.tgz" target="_blank" rel="noopener noreferrer">下载原包 0.3.5</a>
          <p>eSpeak NG · <a href="https://github.com/echogarden-project/espeak-ng-emscripten" target="_blank" rel="noopener noreferrer">Echogarden Emscripten</a> · GPL-3.0</p>
        </details>
      </section>
      ${classroom.render()}
      ${syncPanel?.render() ?? ''}
      <div class="progress-grid">
        <section class="panel panel-pad">
          <div class="panel-head">
            <div><h3>学习设置</h3><p>影响每次抽词的偏好</p></div>
          </div>
          <div class="switch-row">
            <div class="switch-copy">
              <strong>错词优先</strong>
              <span>约 65% 的抽取优先指向待强化、答错或标记模糊的词。</span>
            </div>
            <button class="switch" type="button" role="switch" aria-checked="${settings.wrongBoost}" data-action="toggle-boost" aria-label="错词优先"></button>
          </div>
          <div class="switch-row" style="border-top:1px solid var(--line)">
            <div class="switch-copy">
              <strong>每日目标</strong>
              <span>当前 ${settings.dailyGoal} 词 / 天 · 每组 ${Math.min(words.length,SESSION_SIZE)} 词</span>
            </div>
            <div class="segmented" role="group" aria-label="每日目标词数">
              ${GOAL_OPTIONS.map(
                (goal) =>
                  `<button type="button" data-action="set-goal" data-value="${goal}" aria-pressed="${settings.dailyGoal === goal}">${goal}</button>`,
              ).join('')}
            </div>
          </div>
        </section>

        <section class="panel panel-pad">
          <div class="panel-head">
            <div><h3>进度与数据</h3><p>词库与进度分开，便于迁移</p></div>
          </div>
          <div class="data-actions">
            <button class="data-action" type="button" data-action="export">
              <span class="data-action-icon">${icon('download', 15)}</span>
              <span class="data-action-copy"><strong>导出学习进度</strong><span>下载 JSON 备份</span></span>
            </button>
            <button class="data-action" type="button" data-action="import">
              <span class="data-action-icon">${icon('upload', 15)}</span>
              <span class="data-action-copy"><strong>导入学习进度</strong><span>从 JSON 恢复</span></span>
            </button>
            <button class="data-action danger" type="button" data-action="reset">
              <span class="data-action-icon">${icon('reset', 15)}</span>
              <span class="data-action-copy"><strong>清空本机进度</strong><span>词库不会被删除</span></span>
            </button>
          </div>
          <input id="importFile" type="file" accept="application/json,.json" hidden>
          <button class="button button-secondary" data-action="snapshots">恢复本地快照</button>
          <div class="storage-note">${storeNote}<br>存储键：<code>${progressKey}</code></div>
        </section>
      </div>

      <section class="exam-strip" ${builtinBook?"":"hidden"}>
        <span class="eyebrow">考试信息 · 来自笔记第 13 页</span>
        <p><strong>成绩构成：</strong>${esc(DATA.meta.exam.composition || '平时成绩 45%，期末成绩 55%')}</p>
        <p><strong>期末题型：</strong>${esc(DATA.meta.exam.finalItems || '词汇翻译、句子翻译、段落翻译、英文简答、看图描述')}</p>
        <p><strong>考查范围：</strong>${esc(DATA.meta.exam.scope || '英译汉、汉译英；部分来自课文，部分来自科技论文。')}</p>
      </section>

      <section class="panel panel-pad" ${builtinBook?"":"hidden"}>
        <div class="panel-head"><div><h3>关于词库</h3><p>数据来源与音标说明</p></div><span class="mini-tag">${totalItems} 条</span></div>
        <p style="color:var(--muted);font-size:11px;line-height:1.75">${esc(DATA.meta.notice)}</p>
        <p style="color:var(--muted-2);font-size:10px;line-height:1.7;margin-top:6px">音标来源：${esc(DATA.meta.phoneticCredit)}。释义、笔记、章节均取自你提供的课程整理资料。</p>
      </section>
      ${appFooter()}
    </div>`;
  }

  function getPlanSteps(stats) {
    let active = 0;
    if (stats.seen < totalItems) active = 1;
    else if (stats.weak > 0) active = 2;
    else if (stats.masteryPercent < 80) active = 3;
    const steps = [
      {
        day: 1,
        title: '快速过完词库',
        detail: `已复习 ${stats.seen} / ${totalItems} 词，先建立“见过”的记忆。`,
      },
      {
        day: 2,
        title: '清掉待强化词',
        detail: `剩余 ${stats.weak} 个待强化词；用错词优先反复抽。`,
      },
      {
        day: 3,
        title: '全量自测冲刺',
        detail: `掌握度 ${stats.masteryPercent}% ；目标是 80% 以上。`,
      },
    ];
    return steps.map((step, index) => {
      const day = index + 1;
      let state = 'pending';
      if (day < active) state = 'done';
      else if (day === active) state = 'active';
      else if (active === 0) state = 'done';
      return { ...step, state };
    });
  }

  /* ————— Chrome / nav / interactions ————— */
  function navigate(view) {
    refreshRange();
    if(view==='library') browsing=false;
    if (view === 'study') {
      if (ui.session && ui.session.completed < ui.session.target) resumeQuiz();
      else startQuiz('en-zh');
      return;
    }
    if (!['home', 'library', 'progress','settings','spelling'].includes(view)) return;
    if (view !== ui.view) previousTab = ui.view === 'quiz' ? 'home' : ui.view;
    ui.view = view;
    ui.scrollAnswer = false;
    renderApp();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function setGoal(value) {
    const goal = Number(value);
    if (!GOAL_OPTIONS.includes(goal)) return;
    settings.dailyGoal = goal;
    persist();
    renderApp();
    if (ui.storageOK) showToast(`每日目标已设为 ${goal} 词`);
  }

  function toggleWrongBoost() {
    settings.wrongBoost = !settings.wrongBoost;
    persist();
    renderApp();
    if (ui.storageOK) showToast(settings.wrongBoost ? '已开启错词优先' : '已关闭错词优先');
  }

  function toggleWord(id) {
    if (!ITEMS_BY_ID.has(id)) return;
    ui.library.expanded = ui.library.expanded === id ? null : id;
    renderLibraryResults();
  }

  function jumpToWord(id) {
    const item = ITEMS_BY_ID.get(id);
    if (!item) return;
    ui.library.filter = 'all';
    ui.library.section = 'all';
    ui.library.query = item.en;
    ui.library.expanded = id;
    renderApp();
    const row = document.querySelector(`.word-row .word-row-main[data-id="${cssEscape(id)}"]`);
    row?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(value);
    return String(value).replace(/["\\]/g, '\\$&');
  }

  function clearSearch() {
    ui.library.query = '';
    renderApp();
    setTimeout(() => document.getElementById('libSearch')?.focus(), 0);
  }

  function clearFilters() {
    ui.library.query = '';
    ui.library.filter = 'all';
    ui.library.section = 'all';
    ui.library.expanded = null;
    renderApp();
  }

  function setLibraryFilter(filter) {
    if (!FILTERS.some((entry) => entry.id === filter)) return;
    ui.library.filter = filter;
    renderApp();
  }

  function openWeakLibrary() {
    ui.library.filter = 'weak';
    ui.library.section = 'all';
    ui.library.query = '';
    ui.library.expanded = null;
    navigate('library');
  }

  function showToast(message, duration = 2200) {
    if (!message) return;
    const element = document.createElement('div');
    element.className = 'toast';
    element.textContent = message;
    toastRoot.appendChild(element);
    if (toastRoot.children.length > 3) toastRoot.firstElementChild.remove();
    window.setTimeout(() => {
      element.classList.add('out');
      window.setTimeout(() => element.remove(), 260);
    }, duration);
  }

  function announce(message) {
    if (!liveRegion) return;
    liveRegion.textContent = '';
    window.setTimeout(() => {
      liveRegion.textContent = message;
    }, 20);
  }

  /* ————— Modal ————— */
  let trainingCleanup=null;
  function trainingLinks(){
    return '<section class="training-links"><button data-action="train-radio">磨耳朵</button><button data-action="train-cloze">语境挖空</button><button data-action="train-paper">默写纸</button></section>';
  }
  function openTraining(type){
    const {manager,bookId,items:filtered}=center.snapshot();
    const context={rows:manager.items(),filtered,bookId,lookup:key=>resolver.lookup(progress,key)};
    const titles={radio:'磨耳朵',paper:'A4 默写纸',cloze:'语境挖空'};
    openModal(titles[type],'<div class="training"></div>');
    const root=modalRoot.querySelector('.training');
    const card=modalRoot.querySelector('.modal-card');
    card.classList.add('training-card');
    function select(name,title,values,selected){
      return '<label>'+title+'<select name="'+name+'">'+Object.entries(values).map(([k,v])=>
        '<option value="'+esc(k)+'" '+(String(selected)===k?'selected':'')+'>'+esc(v)+'</option>').join('')+'</select></label>';
    }
    const title='<small>'+esc(bookName)+' · 当前筛选 '+filtered.length+' 词</small>';
    const fail=msg=>{root.querySelector('[role=status]').textContent=msg;};
    if(type==='paper'){
      root.innerHTML=title+'<form>'+select('range','导出范围',paperRanges,'filtered')+
        select('mode','试卷模式',paperModes,'enZh')+
        [['phonetic','音标提示'],['answers','附加参考答案页'],['header','打印日期与页眉']].map(([k,t])=>
          '<label><input type="checkbox" name="'+k+'" '+(k==='phonetic'?'':'checked')+'>'+t+'</label>').join('')+
        '<button class="accent">预览并打印 / 导出 PDF</button></form><small role="status"></small><div class="sheet"></div>';
      const form=root.querySelector('form'),sheet=root.querySelector('.sheet');
      const fields=form.elements;
      form.onchange=()=>{
        fields.answers.disabled=fields.mode.value==='study';
        sheet.replaceChildren();fail('');
      };
      form.onsubmit=e=>{
        e.preventDefault();
        try{
          const paper=createPaper({...context,bookName,range:fields.range.value,mode:fields.mode.value,
            answers:fields.answers.checked,header:fields.header.checked,phonetic:fields.phonetic.checked});
          previewPaper(sheet,paper,{notify:showToast});
          fail(paper.total+' 词 · 打印时选择 A4 纵向，关闭浏览器默认页眉页脚');
          sheet.scrollIntoView({block:'start'});
        }catch(err){fail(err.message);}
      };
      return;
    }
    if(type==='cloze'){
      const quiz=createClozeMode(filtered,{notify:msg=>showToast(msg,4200),onFallback:()=>{
        closeModal();
        if(filtered.length)startQuiz('en-zh');else navigate('library');
      }});
      if(!quiz)return;
      let score=0;
      function draw(){
        const {card:question,index,total,result}=quiz.current();
        if(!question){
          root.innerHTML='<h3>本组完成 · 答对 '+score+' / '+total+'</h3><button data-action="close-modal">完成</button>';
          return;
        }
        root.innerHTML=title+'<small>语境练习 '+(index+1)+' / '+total+' · 本组单独计分</small>'+
          '<p class="context-line">'+esc(result?question.original:question.prompt)+'</p>'+
          '<details><summary>中文提示</summary>'+esc(question.item.zh)+'</details>'+
          (result?'<h3>'+(result.right?'回答正确':'请核对词形与拼写')+'</h3>'+
            result.gaps.map(g=>'<div>'+g.letters.map(l=>l.wrong?'<mark>'+esc(l.text)+'</mark>':esc(l.text)).join('')+
              ' · '+esc(g.answer)+'</div>').join('')+renderClozeDetails(question.item,allIds)+
            '<button class="accent">下一题</button>':
            '<form>'+question.answers.map((_,i)=>'<input required maxlength="260" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="第 '+(i+1)+' 空" placeholder="第 '+(i+1)+' 空 · 输入句中词形">').join('')+
            '<button class="accent">检查答案</button></form>');
        card.scrollTop=0;
        if(result)root.querySelector('button').onclick=()=>{quiz.next();draw();};
        else root.querySelector('form').onsubmit=e=>{
          e.preventDefault();
          const inputs=[...root.querySelectorAll('input')];
          const empty=inputs.find(i=>!i.value.trim());
          if(empty)return empty.focus();
          if(quiz.submit(inputs.map(i=>i.value)).right)score++;
          draw();
        };
      }
      draw();
      return;
    }
    const player=createRadioPlayer({scope:profile.scope,notify:msg=>{fail(msg);showToast(msg,4000);},
      audio:trainingAudio(msg=>{fail(msg);showToast(msg,4000);}),onChange:paint});
    const saved=player.checkpoint();
    const canResume=saved?.bookId===bookId&&!saved.ended&&['book','filtered','core','wrong'].includes(saved.range);
    const opts={...radioDefaults,...(canResume?saved.options:{})};
    const numbers=(min,max,unit)=>Object.fromEntries(Array.from({length:max-min+1},(_,i)=>[min+i,(min+i)+unit]));
    root.innerHTML=title+'<div class="radio-face"><small></small><strong>准备播放</strong><p>仅使用设备离线语音</p></div>'+
      '<div class="radio-actions"><button>上一词</button><button class="accent">播放</button><button>下一词</button></div>'+
      '<small role="status">部分手机锁屏后可能暂停，返回后可继续播放。</small>'+
      '<button class="sleep-toggle">睡眠暗屏</button><form>'+
      select('range','播放范围',{filtered:'当前筛选',book:'整本词书',core:'高频未掌握词',wrong:'历史错词'},canResume?saved.range:'filtered')+
      select('order','播放顺序',{sequence:'顺序',random:'随机',repeat:'单词循环'},opts.order)+
      select('rate','语速',{'0.8':'0.8×','1':'1.0×','1.2':'1.2×'},opts.rate)+
      select('minutes','定时关闭',{0:'不限时',15:'15 分钟',30:'30 分钟',60:'60 分钟'},opts.minutes)+
      select('english','英文',numbers(1,5,' 遍'),opts.english)+select('gap','英文后停顿',numbers(0,10,' 秒'),opts.gap)+
      select('chinese','中文',numbers(0,5,' 遍'),opts.chinese)+select('interval','切词间隔',numbers(0,10,' 秒'),opts.interval)+'</form>';
    const form=root.querySelector('form'),face=root.querySelector('.radio-face');
    const [prev,toggle,next]=root.querySelectorAll('.radio-actions button');
    const sleep=root.querySelector('.sleep-toggle');
    function paint(s){
      if(card.classList.contains('sleeping')){
        if(s.playing)void wake();else unlock();
      }
      prev.disabled=next.disabled=!s.item;
      toggle.textContent=s.playing?'暂停':s.ended?'重播':'播放';
      if(!s.item)return;
      face.querySelector('small').textContent=(s.index+1)+' / '+s.total+
        (s.deadline?' · '+new Date(s.deadline).toLocaleTimeString('zh-CN')+' 关闭':'');
      face.querySelector('strong').textContent=s.item.en;
      face.querySelector('p').textContent=s.item.zh;
    }
    function load(resume){
      const {range,order,...data}=Object.fromEntries(new FormData(form));
      const settings={order,...Object.fromEntries(Object.entries(data).map(([k,v])=>[k,Number(v)]))};
      return player.load({...context,range,settings,resume});
    }
    let ready=load(canResume);
    paint(player.snapshot());
    form.onchange=()=>{
      player.stop();
      fail('已调整设置，点击播放开始');
      ready=load(false);
      if(!ready){
        face.querySelector('strong').textContent='暂无词条';
        face.querySelector('p').textContent=face.querySelector('small').textContent='';
        prev.disabled=next.disabled=true;
      }
    };
    prev.onclick=player.previous;next.onclick=player.next;
    toggle.onclick=()=>{
      if(!ready)return fail('请先选择有词条的范围');
      if(player.snapshot().playing)player.pause();
      else{fail('锁屏后如遇中断，请返回此处继续播放');voice.unlock();player.play();}
    };
    let lock=null,requesting=false;
    async function wake(){
      if(!card.classList.contains('sleeping')||lock||requesting||document.hidden||!player.snapshot().playing)return;
      requesting=true;
      try{
        const held=await navigator.wakeLock.request('screen');
        if(!card.classList.contains('sleeping')||!player.snapshot().playing)return await held.release();
        lock=held;
        held.onrelease=()=>{if(lock===held)lock=null;};
      }catch{fail('无法保持亮屏，系统息屏后播放可能暂停');}
      finally{requesting=false;}
    }
    function unlock(){lock?.release().catch(()=>{});lock=null;}
    function release(){
      card.classList.remove('sleeping');
      unlock();
    }
    sleep.onclick=()=>{
      if(card.classList.contains('sleeping')){release();sleep.textContent='睡眠暗屏';}
      else{card.classList.add('sleeping');sleep.textContent='退出暗屏';card.scrollTop=0;void wake();}
    };
    document.addEventListener('visibilitychange',wake);
    trainingCleanup=()=>{document.removeEventListener('visibilitychange',wake);release();player.destroy();};
  }

  function openModal(title, bodyHtml) {
    if(trainingCleanup){trainingCleanup();trainingCleanup=null;}
    audio.stop();
    ui.lastFocused = document.activeElement;
    ui.modalOpen = true;
    document.body.classList.add('modal-open');
    modalRoot.innerHTML = `<div class="modal-backdrop">
      <section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="modalTitle">
        <header class="modal-head">
          <h2 id="modalTitle">${esc(title)}</h2>
          <button class="modal-close" type="button" data-action="close-modal" aria-label="关闭">${icon('x', 17)}</button>
        </header>
        <div class="modal-body">${bodyHtml}</div>
      </section>
    </div>`;
    window.setTimeout(() => modalRoot.querySelector('.modal-close')?.focus(), 20);
  }

  function closeModal() {
    if (!ui.modalOpen) return;
    if(trainingCleanup){trainingCleanup();trainingCleanup=null;}
    syncPanel?.dismiss();
    ui.modalOpen = false;
    document.body.classList.remove('modal-open');
    modalRoot.innerHTML = '';
    if (ui.lastFocused && typeof ui.lastFocused.focus === 'function') {
      ui.lastFocused.focus({ preventScroll: true });
    }
  }

  function openHelp() {
    openModal(
      '使用说明',
      `<h3>三种复习方式</h3>
      <ul>
        <li><strong>英译汉（主模式）</strong>：只显示英文和音标，先自己回忆中文；点卡片或“显示答案”后才展开释义、词性、笔记与例句。</li>
        <li><strong>汉译英</strong>：给中文选 4 个英文选项，干扰项优先来自形近词和同主题术语；选完才显示解析。</li>
        <li><strong>单词语块</strong>：在词库展开任意词条后可单独练这个词。</li>
      </ul>
      <h3>三档反馈</h3>
      <p>选择题首次作答即记录对错，答错须重答，纠错后不能选“认识”。正常揭晓后选择“不认识 / 模糊 / 认识”。这些反馈会影响每个词的权重和掌握度，错词会优先再次出现。</p>
      <h3>键盘快捷键</h3>
      <ul>
        <li><code>空格</code> / <code>Enter</code>：英译汉揭晓答案</li>
        <li><code>A</code>–<code>D</code> 或 <code>1</code>–<code>4</code>：汉译英选择选项</li>
        <li><code>1</code> / <code>2</code> / <code>3</code>：揭晓后选择不认识 / 模糊 / 认识</li>
        <li><code>←</code>：答案展开后换一词</li>
      </ul>
      <h3>数据与离线</h3>
      <p>词库在 <code>data/vocabulary.json</code>，学习进度单独保存在浏览器 localStorage。可在“进度”页导出或导入 JSON；清空浏览器数据会同时清空进度。</p>
      <div class="modal-note">音标仅在离线词典数据可查时补充；原资料没有的例句不自动生成。PWA 离线缓存首次需在 HTTPS 或 localhost 下打开一次。</div>`,
    );
  }

  function openInstallModal() {
    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    const canPrompt = Boolean(ui.deferredPrompt);
    const note =
      window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
        ? '当前页面满足 PWA 安装的安全上下文要求。'
        : '注意：普通局域网 HTTP 地址通常不能注册 Service Worker，也无法完整离线。请部署到 HTTPS 静态托管，或使用 HydroVocab-offline.html 单文件版。';
    openModal(
      '添加到主屏幕',
      `<h3>像 App 一样全屏使用</h3>
      <p>安装后图标会出现在手机桌面，打开时没有浏览器地址栏。首次打开请保持联网，之后由 Service Worker 缓存离线使用。</p>
      ${canPrompt ? '<div class="modal-actions"><button class="button button-primary" type="button" data-action="install-now">立即安装</button></div>' : ''}
      <div class="platform-instructions">
        <div class="platform-box">
          <strong>iPhone / iPad · Safari</strong>
          <p>点击底部“分享”按钮 → 向下找到“添加到主屏幕” → 确认添加。iOS 不支持自动安装弹窗。</p>
        </div>
        <div class="platform-box">
          <strong>Android · Chrome / Edge</strong>
          <p>点击右上角菜单 → “安装应用”或“添加到主屏幕”。也可以点页面右上角的“安装”按钮。</p>
        </div>
        <div class="platform-box">
          <strong>桌面浏览器</strong>
          <p>地址栏右侧的安装图标，或浏览器菜单中的“安装 HydroVocab”。</p>
        </div>
      </div>
      <div class="modal-note">${note}</div>
      ${ui.isSingleFile ? '<div class="modal-note">你正在使用本地离线版：不需要安装，也可以直接把 HTML 文件发到手机、用浏览器打开。完整 PWA 能力（添加到主屏幕并离线缓存）建议走 HTTPS 部署。</div>' : ''}`,
    );
  }

  function openResetModal() {
    openModal(
      '清空学习进度？',
      `<p>这会删除当前浏览器中的全部复习记录、掌握度和错词权重，但不会删除任何词库内容。清空前自动备份，可从最近三份快照中恢复。</p>
      <div class="modal-note">如果你想保留数据，请先返回“进度”页导出 JSON 备份。</div>
      <div class="modal-actions">
        <button class="button button-secondary" type="button" data-action="close-modal">取消</button>
        <button class="button button-danger" type="button" data-action="confirm-reset">确认清空</button>
      </div>`,
    );
  }


  function openImportConfirm(data,restore=false) {
    ui.pendingImport={...data,restore};
    const ids=Object.keys(data.progress.items);
    const overlap=ids.filter(id=>progress.items[id]).length;
    openModal(restore?'恢复快照？':'导入学习进度？',
      `<p>当前 ${Object.keys(progress.items).length} 词 / ${progress.history.length} 条记录<br>
      导入 ${ids.length} 词 / ${data.progress.history.length} 条记录 · 重叠 ${overlap} 词</p>
      <p>合并会按事件去重并保留本机设置。旧版重叠汇总采用较新记录。覆盖会替换进度及文件中提供的设置。操作前自动备份。</p>
      <div class="modal-actions">
      <button class="button button-secondary" data-action="close-modal">取消</button>
      <button class="button button-secondary" data-action="overwrite">覆盖</button>
      ${restore?'':'<button class="button button-primary" data-action="confirm-import">合并（推荐）</button>'}</div>`);
  }
  function showSnapshots() {
    try {
      ui.backups=store.snapshots();
      openModal('本地快照',ui.backups.map((s,i)=>
        `<p><button class="button button-secondary" data-action="restore" data-index="${i}">${new Date(s.at).toLocaleString()} · ${Object.keys(s.progress.items).length} 词 / ${s.progress.history.length} 条</button></p>`
      ).join('') || '<p>尚无快照</p>');
    } catch { showToast('读取快照失败'); }
  }
  function replaceData(next,prefs,message) {
    try {
      if (!ui.storageOK) throw Error();
      store.save(next,prefs,true);
    } catch {
      showToast('备份或写入失败，已取消操作，请导出后检查存储空间');
      return;
    }
    progress=next;
    settings=prefs;
    ui.pendingImport=null;
    ui.session=null;
    spelling.reset();
    closeModal();
    renderApp();
    showToast(message);
    return true;
  }
  function applyPendingImport(overwrite=false) {
    const data=ui.pendingImport;
    if (!data) return;
    if (overwrite && !window.confirm('确认覆盖当前学习进度？')) return;
    try {
      const next=overwrite?data.progress:merge(progress,data.progress);
      replaceData(next,overwrite && data.settings || settings,'已保存 '+next.history.length+' 条记录');
    } catch (err) { showToast(err.message); }
  }
  let pickingDocument = false;
  async function downloadProgress() {
    if (pickingDocument) return;
    const payload = {
      app: 'HydroVocab',
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      progress,
      settings,
    };
    const json = JSON.stringify(payload, null, 2);
    const filename = 'HydroVocab-progress-' + payload.exportedAt.slice(0,10) + '.json';
    if (new TextEncoder().encode(json).length > CONFIG.storage.importLimitBytes) {
      return showToast('进度超过 24 MB，无法导出可恢复的备份');
    }
    if (native.android) {
      if (!native.filesAvailable) return showToast('当前安装包缺少文件插件，请更新 APK');
      pickingDocument = true;
      try {
        const result = await native.exportFile(filename,json);
        if (result?.cancelled === false) showToast('进度文件已保存');
      } catch { showToast('导出未完成，请检查文件权限和剩余空间'); }
      finally { pickingDocument = false; }
      return;
    }
    const blob = new Blob([json], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast('已请求下载，请检查下载列表');
  }


  function resetProgress() {
    replaceData(freshProgress(),settings,'本机学习进度已清空');
  }
  async function pickImport() {
    if (pickingDocument) return;
    if (!native.android) return document.getElementById('importFile')?.click();
    if (!native.filesAvailable) return showToast('当前安装包缺少文件插件，请更新 APK');
    pickingDocument = true;
    try {
      const text = await native.importFile();
      if (text !== null) previewImport(text);
    } catch { showToast('读取失败，请检查文件权限及大小'); }
    finally { pickingDocument = false; }
  }
  function previewImport(text) {
    try {
      openImportConfirm(decode(JSON.parse(text.replace(/^\uFEFF/,'')),resolver.ids));
    } catch (err) { showToast(err instanceof SyntaxError?'JSON 格式错误':err.message); }
  }
  async function importFile(file) {
    if (!file) return;
    if (file.size>CONFIG.storage.importLimitBytes) return showToast('导入文件超过 24 MB');
    try { previewImport(await file.text()); }
    catch { showToast('无法读取所选文件'); }
  }
  function setupInstall() {
    if (native.android) return;
    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      ui.deferredPrompt = event;
      updateChrome();
    });
    window.addEventListener('appinstalled', () => {
      ui.deferredPrompt = null;
      ui.isStandalone = true;
      updateChrome();
      showToast('已安装到主屏幕');
      renderApp();
    });
    window.matchMedia('(display-mode: standalone)').addEventListener?.('change', (event) => {
      ui.isStandalone = event.matches;
      updateChrome();
      renderApp();
    });
  }

  async function installNow() {
    if (ui.isStandalone) {
      showToast('已经在独立应用模式中运行');
      return;
    }
    if (!ui.deferredPrompt) {
      openInstallModal();
      return;
    }
    closeModal();
    const prompt = ui.deferredPrompt;
    ui.deferredPrompt = null;
    try {
      await prompt.prompt();
      const choice = await prompt.userChoice;
      if (choice && choice.outcome === 'accepted') {
        showToast('正在安装…');
      } else {
        showToast('已取消安装，可随时在浏览器菜单中重试');
      }
    } catch (error) {
      openInstallModal();
    }
  }

  function registerServiceWorker() {
    if (ui.isSingleFile) return;
    if (!('serviceWorker' in navigator)) return;
    if (window.location.protocol !== 'https:' && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
      return;
    }
    navigator.serviceWorker
      .register('./sw.js')
      .then((registration) => {
        registration.addEventListener('updatefound', () => {
          const worker = registration.installing;
          if (!worker) return;
          worker.addEventListener('statechange', () => {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
              showToast('有新版本，刷新页面即可更新', 3200);
            }
          });
        });
      })
      .catch(() => {
        /* File protocol, private mode, or unsupported environment. */
      });
  }

  function updateConnection() {
    const offlineChip = document.getElementById('offlineChip');
    if (offlineChip) offlineChip.hidden = navigator.onLine;
    if (!navigator.onLine) {
      showToast('当前处于离线模式：已缓存的词库仍可继续使用', 3000);
    }
  }

  /* ————— Swipe / keyboard ————— */
  function attachSwipe() {
    const card = document.getElementById('quizCard');
    if (!card) return;
    let startX = 0;
    let startY = 0;
    let dx = 0;
    let active = false;
    let dragging = false;
    let pointerId = null;
    const interactiveSelector = 'button, a, input, select, textarea, .options, .answer-panel';

    function resetCard() {
      card.classList.remove('dragging');
      card.style.transform = '';
    }

    card.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (event.target.closest(interactiveSelector)) return;
      if (!ui.session || !ui.session.current) return;
      startX = event.clientX;
      startY = event.clientY;
      dx = 0;
      active = true;
      dragging = false;
      pointerId = event.pointerId;
      try {
        card.setPointerCapture(pointerId);
      } catch (error) {
        /* Older engines can decline pointer capture. */
      }
    });

    card.addEventListener('pointermove', (event) => {
      if (!active) return;
      const moveX = event.clientX - startX;
      const moveY = event.clientY - startY;
      if (!dragging && Math.abs(moveX) < 9 && Math.abs(moveY) < 9) return;
      if (Math.abs(moveY) > Math.abs(moveX) * 1.2) {
        active = false;
        resetCard();
        return;
      }
      if (Math.abs(moveX) > 10) {
        dragging = true;
        event.preventDefault();
        card.classList.add('dragging');
        dx = moveX;
        card.style.transform = `translateX(${dx}px) rotate(${(dx * 0.012).toFixed(2)}deg)`;
      }
    });

    function finishSwipe(event) {
      if (!active) return;
      active = false;
      const moved = dragging;
      const amount = dx;
      dragging = false;
      resetCard();
      if (!ui.session || !ui.session.current) return;
      if (!moved || Math.abs(amount) < 8) {
        if (!ui.session.current.revealed) revealCurrent();
        return;
      }
      if (Math.abs(amount) >= 76) {
        if (!ui.session.current.revealed) {
          revealCurrent();
        } else if (amount < 0) {
          skipCurrent();
        } else {
          showToast('左滑可以换一词');
        }
      } else {
        showToast('滑动距离不够，继续向左滑');
      }
      if (pointerId !== null) {
        try {
          card.releasePointerCapture(pointerId);
        } catch (error) {
          /* Ignore. */
        }
        pointerId = null;
      }
    }

    card.addEventListener('pointerup', finishSwipe);
    card.addEventListener('pointercancel', () => {
      active = false;
      dragging = false;
      resetCard();
    });
  }

  function handleKeyboard(event) {
    if (ui.modalOpen) {
      if (event.key === 'Escape') closeModal();
      return;
    }
    if (ui.view !== 'quiz' || !ui.session || !ui.session.current) return;
    if (event.repeat) return;
    const activeTag = document.activeElement ? document.activeElement.tagName : '';
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag)) return;
    const session = ui.session;
    const current = session.current;
    if (!current.revealed) {
      if (event.key === ' ' || event.key === 'Enter') {
        const onButton = event.target.closest && event.target.closest('button');
        if (onButton) return;
        event.preventDefault();
        revealCurrent();
        return;
      }
      if (session.mode === 'zh-en' && current.selected === null) {
        const indexFromLetter = LETTERS.findIndex(
          (letter) => letter.toLowerCase() === event.key.toLowerCase(),
        );
        const indexFromNumber = Number(event.key) - 1;
        const index = indexFromLetter >= 0 ? indexFromLetter : indexFromNumber;
        if (index >= 0 && index < current.options.length) {
          event.preventDefault();
          chooseOption(index);
        }
      }
      return;
    }
    if (event.key === '1' || event.key === '2' || event.key === '3') {
      event.preventDefault();
      rateCurrent(['unknown', 'fuzzy', 'known'][Number(event.key) - 1]);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      skipCurrent();
    } else if (event.key === 'Escape') {
      exitQuiz();
    }
  }

  /* ————— Event binding ————— */
  function bindEvents() {
    window.addEventListener('pagehide',audio.stop);
    document.addEventListener('visibilitychange',()=>{ if (document.hidden) audio.stop(); });
    main.addEventListener('input', e => {
      if (e.target.form?.id === 'dictate') spelling.draft(e.target.value);
    });
    main.addEventListener('submit', e => {
      if (e.target.id !== 'dictate') return;
      e.preventDefault();
      const advance = !!spelling.current().result;
      if (advance) spelling.next();
      else if (!spelling.submit(e.target.querySelector('input').value)) return showToast('请先输入英文');
      renderApp();
      main.querySelector(advance ? '#dictate input' : '#dictate button')?.focus();
    });
    document.addEventListener('click', (event) => {
      const navTarget = event.target.closest('[data-nav]');
      if (navTarget) {
        event.preventDefault();
        navigate(navTarget.dataset.nav);
        return;
      }

      const filterTarget = event.target.closest('[data-filter]');
      if (filterTarget) {
        setLibraryFilter(filterTarget.dataset.filter);
        return;
      }

      const actionTarget = event.target.closest('[data-action]');
      if (!actionTarget) return;
      const action = actionTarget.dataset.action;
      switch (action) {
        case 'train-radio':case 'train-paper':case 'train-cloze':
          openTraining(action.slice(6));break;
        case 'voice-install':audio.stop();void voice.install();break;
        case 'voice-import':document.getElementById('voice-file').click();break;
        case 'voice-test':{
          const lang=actionTarget.dataset.voiceTest;
          voice.unlock();
          void audio.speakOffline(lang==='zh-CN'?'降水和地下水补给':'Precipitation and groundwater recharge',{lang});
          break;
        }
        case 'check-software': void checkSoftware();break;
        case 'check-books':
          navigate('library');
          centerRoot.querySelector('[data-vc=refresh]')?.click();
          break;
        case 'import-book': center.pick();break;
        case 'switch-slot':
          void switchSlot();
          break;
        case 'class-sync':
          void classroom.run(actionTarget.dataset.op);
          break;
        case 'sync':
          if (classroom.active() || classroom.busy()) return showToast('使用 GitHub 前请先退出班级同步');
          if (!switching) void syncPanel?.run(actionTarget.dataset.sync);
          break;
        case 'listen':
          listen(actionTarget);
          break;
        case 'spell-retry':
          spelling.retryWord();
          renderApp();
          main.querySelector('#dictate input')?.focus();
          break;
        case 'exam':
          examMode=!examMode;
          try { localStorage.setItem(examKey,examMode?'1':'0'); }
          catch { showToast('突击模式仅在本次打开时生效'); }
          renderApp();
          break;
        case 'reading':
          startQuiz(actionTarget.dataset.mode,null,null,true);
          break;
        case 'retry':
          if (ui.session?.current) retry(ui.session.current);
          renderApp();
          break;
        case 'snapshots': showSnapshots(); break;
        case 'restore': openImportConfirm(ui.backups[Number(actionTarget.dataset.index)],true); break;
        case 'overwrite': applyPendingImport(true); break;
        case 'help':
          openHelp();
          break;
        case 'install':
          installNow();
          break;
        case 'install-now':
          installNow();
          break;
        case 'close-modal':
          closeModal();
          break;
        case 'start':
          startQuiz(actionTarget.dataset.mode || 'en-zh');
          break;
        case 'resume-quiz':
          resumeQuiz();
          break;
        case 'practice':
          if (actionTarget.dataset.id) {
            startQuiz(actionTarget.dataset.mode || 'en-zh', actionTarget.dataset.id, 'library');
          }
          break;
        case 'quiz-exit':
          exitQuiz();
          break;
        case 'quiz-skip':
          skipCurrent();
          break;
        case 'reveal':
          revealCurrent();
          break;
        case 'choose':
          chooseOption(Number(actionTarget.dataset.index));
          break;
        case 'rate':
          rateCurrent(actionTarget.dataset.rate);
          break;
        case 'restart-quiz':
          if (ui.session) startQuiz(ui.session.mode, null, ui.session.from, ui.session.reading);
          break;
        case 'set-goal':
          setGoal(actionTarget.dataset.value);
          break;
        case 'toggle-boost':
          toggleWrongBoost();
          break;
        case 'goto-weak':
          openWeakLibrary();
          break;
        case 'toggle-word':
          toggleWord(actionTarget.dataset.id);
          break;
        case 'jump-word':
          jumpToWord(actionTarget.dataset.id);
          break;
        case 'clear-search':
          clearSearch();
          break;
        case 'clear-filters':
          clearFilters();
          break;
        case 'export':
          downloadProgress();
          break;
        case 'import':
          void pickImport();
          break;
        case 'reset':
          openResetModal();
          break;
        case 'confirm-reset':
          resetProgress();
          break;
        case 'confirm-import':
          applyPendingImport();
          break;
        default:
          break;
      }
    });

    main.addEventListener('input', (event) => {
      if (event.target && event.target.id === 'libSearch') {
        ui.library.query = event.target.value;
        renderLibraryResults();
      }
    });

    main.addEventListener('change', (event) => {
      if (event.target && event.target.id === 'sectionSelect') {
        ui.library.section = event.target.value;
        ui.library.expanded = null;
        renderApp();
      }
      if(event.target?.id==='voice-file'){
        const file=event.target.files[0];
        event.target.value='';
        if(file){audio.stop();void voice.install(file);}
        return;
      }
      if (event.target && event.target.id === 'importFile') {
        const file = event.target.files && event.target.files[0];
        importFile(file);
        event.target.value = '';
      }
    });

    modalRoot.addEventListener('click', (event) => {
      if (event.target.classList.contains('modal-backdrop')) closeModal();
    });

    document.addEventListener('keydown', handleKeyboard);

    window.addEventListener('online', () => {
      updateConnection();
      showToast('网络已恢复');
    });
    window.addEventListener('offline', updateConnection);

    window.addEventListener('storage', (event) => {

      if (event.key===progressKey || event.key===null) {
        if (!ui.storageOK) return;
        ({progress,settings,error}=store.load());
        ui.storageOK=!error;
        ui.session=null;
        spelling.reset();
        if (ui.view==='quiz') ui.view='home';
        closeModal();
        renderApp();
        showToast(error || '已同步其他标签页进度，请重新开始本组');
      }
    });
  }

  function init() {
    const tabs = [
      ['home','首页','M3 10L12 3L21 10V21H15V14H9V21H3Z'],
      ['study','背词','M3 5Q7 3 12 6Q17 3 21 5V20Q17 18 12 21Q7 18 3 20ZM12 6V21'],
      ['spelling','拼写','M4 16L17 3L21 7L8 20L3 21ZM14 6L18 10M12 21H21'],
      ['library','词库','M4 4V20M9 4V20M14 5L20 20'],
      ['settings','设置','M3 7H7M11 7H21M3 17H13M17 17H21M7 7a2 2 0 1 0 4 0a2 2 0 1 0 -4 0M13 17a2 2 0 1 0 4 0a2 2 0 1 0 -4 0']
    ];
    for (const nav of document.querySelectorAll('.bottom-nav,.desktop-nav')) {
      nav.innerHTML = tabs.map(([id,label,path]) => `<button type="button" data-nav="${id}" aria-label="${id==='settings'?'设置与存档':label}">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8"><path d="${path}"/></svg>${label}</button>`).join('');
    }
    const dark = window.matchMedia('(prefers-color-scheme: dark)');
    const tint = () => document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark.matches ? '#0d202b' : '#006d82');
    tint();
    dark.addEventListener?.('change', tint);
    if (native.android && window.Capacitor.isPluginAvailable?.('App')) {
      const app = window.Capacitor.Plugins.App;
      let lastBack = 0;
      const onBack = () => {
        const sleeping=modalRoot.querySelector('.sleeping .sleep-toggle');
        if(sleeping)return sleeping.click();
        if(center.closePreview())return;
        if(ui.view==='library'&&browsing&&!ui.modalOpen)return navigate('library');
        if (ui.modalOpen) return closeModal();
        if (ui.view === 'quiz') return exitQuiz();
        if (ui.view !== 'home') {
          navigate(previousTab);
          previousTab = 'home';
          lastBack = 0;
        } else if (Date.now() - lastBack < 1800) {
          app.exitApp().catch(() => showToast('暂时无法退出'));
        } else {
          lastBack = Date.now();
          showToast('再按一次退出 HydroVocab');
        }
      };
      // Capacitor's injected bridge can return a handle synchronously.
      // A missing or rejected listener must never block the first render.
      Promise.resolve().then(() => app.addListener('backButton', onBack))
        .catch(() => console.warn('Android back listener unavailable'));
    }
    bindEvents();
    if (error) showToast(error);
    setupInstall();
    registerServiceWorker();
    updateConnection();
    const shortcutMode = new URLSearchParams(window.location.search).get('mode');
    if (shortcutMode && MODES[shortcutMode]) {
      startQuiz(shortcutMode);
    } else {
      renderApp();
    }
    setTimeout(() => {
      if (!preferenceWarning && !native.android && ui.isSingleFile && ui.storageOK && navigator.onLine) {
        showToast('本地词库已就绪，断网也可学习', 2600);
      }
    }, 700);
  }

  function offerUpdate(result) {
    if (result.vocabulary) showToast('词库已更新，下次启动生效');
    const apk = result.state === 'apk-required';
    if (!apk && result.state !== 'web-staged') return;
    document.getElementById('updateBar')?.remove();
    const bar = document.createElement('aside');
    bar.id = 'updateBar';
    bar.hidden = !['settings','home'].includes(ui.view);
    bar.style.cssText = 'position:fixed;bottom:calc(84px + env(safe-area-inset-bottom,0px));left:4%;right:4%;z-index:90;display:flex;flex-wrap:wrap;gap:6px;background:#075766;color:white;padding:10px;border-radius:16px';
    function action(label, handler, href) {
      const el = document.createElement(href ? 'a' : 'button');
      el.className = 'button button-primary';
      el.style.cssText = 'min-height:48px;min-width:48px;flex:auto';
      el.textContent = label;
      if (href) {
        el.href = href;
        el.rel = 'noopener noreferrer';
      } else el.onclick = handler;
      bar.append(el);
      return el;
    }
    if (apk) {
      result.urls.forEach((url, i) => action(i ? '镜像 ' + i : '下载 APK ' + result.version, null, url));
    } else {
      const apply = action('发现新版本 ' + result.webVersion + '，点击应用更新', async () => {
        const blocked = () => !['home','settings'].includes(ui.view) || ui.modalOpen || pickingDocument || switching || classroom.busy() || syncPanel?.isBusy() ||
          (ui.session && ui.session.completed < ui.session.target);
        if (blocked()) return showToast('请先结束本组练习并关闭弹窗');
        apply.disabled = true;
        try {
          const status = await store.flush();
          if (!ui.storageOK || status.conflict || status.local === 'error') {
            showToast('存档异常，请先导出并核对进度');
            return;
          }
          if (blocked()) return showToast('请返回首页后再更新');
          await live.apply({version: result.webVersion});
          bar.remove();
        } catch { showToast('更新未能应用，已保留原版本'); }
        finally { apply.disabled = false; }
      });
    }
    action('稍后', () => bar.remove());
    document.body.append(bar);
  }

  await center.mount(centerRoot);
  applyRange(center.snapshot());
  init();
  if(preferenceWarning)showToast('无法读取词书筛选，已显示全部词汇。学习进度保留。',4200);
  // An unconfirmed trial is discarded by Android after 20 seconds.
  if (updater && ui.storageOK && !store.report().conflict) {
    if (live && main.childElementCount) {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      try { await live.ready({version: APP_VERSION}); }
      catch (err) {
        // Normal cold starts have no trial to confirm.
        if (err?.code !== 'NOT_READY') return;
      }
    }
    void checkSoftware();
  }
})().catch(() => {
  const root = document.getElementById('main');
  if (root) root.textContent = '启动异常，未清除学习进度。请稍候或重新打开应用。';
});
