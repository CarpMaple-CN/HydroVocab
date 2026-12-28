import { createAudio, speechText } from './audio.js';
import { filterVocabulary } from './vocabFilter.js';

const radioDefaults={english:2,chinese:1,gap:1,interval:2,rate:1,minutes:0,order:'sequence'};
function radioRange(rows,filtered,lookup,range){
  if(range==='book')return rows;
  if(range==='filtered')return filtered;
  if(range==='core')return filterVocabulary(rows,lookup,{tags:['high_frequency'],unmastered:true}).items;
  if(range==='wrong')return filterVocabulary(rows,lookup,{wrong:true}).items;
  return [];
}

// One instance per active profile. No learning records or cloud credentials are written.
function createRadioPlayer({scope,host=globalThis,notify=()=>{},onChange=()=>{},adapter,
  audio=createAudio({host,notify,adapter})}={}){
  if(!scope)throw Error('缺少档案标识');
  const key=scope+'.radio.v1';
  const media=host.navigator?.mediaSession;
  let queue=[],index=0,step=0,playing=false,epoch=0,timer,alarm,deadline=0;
  let options={...radioDefaults},bookId,range,seed,ended=false,disposed=false;
  const snapshot=()=>({item:queue[index],index,total:queue.length,step,playing,ended,
    deadline,bookId,range,options:{...options}});
  function save(){
    if(!queue.length)return;
    try{host.localStorage.setItem(key,JSON.stringify({bookId,range,seed,options,
      wordKey:queue[index]?.wordKey,step,ended}));}catch{/* Playback works without persistence. */}
  }
  function checkpoint(){
    try{return JSON.parse(host.localStorage.getItem(key))||null;}catch{return null;}
  }
  function update(){
    const item=queue[index];
    if(media){
      try{media.playbackState=playing?'playing':ended?'none':'paused';}catch{}
      try{
        if(item&&host.MediaMetadata)media.metadata=new host.MediaMetadata({
          title:item.en,artist:item.zh,album:'HydroVocab · 磨耳朵'});
      }catch{}
    }
    save();
    onChange(snapshot());
  }
  // Invalidate pending voice callbacks before cancelling the device engine.
  function interrupt(){
    epoch++;
    clearTimeout(timer);
    audio.stop();
  }
  function pause(){
    if(!queue.length)return;
    playing=false;
    interrupt();
    update();
  }
  function stop(){
    clearTimeout(alarm);
    deadline=0;
    pause();
  }
  function expired(){
    if(!deadline||Date.now()<deadline)return false;
    stop();
    notify('定时播放已结束');
    return true;
  }
  function play(){
    if(disposed||playing||!queue.length||expired())return;
    if(ended){index=step=0;ended=false;}
    if(options.minutes&&!deadline){
      deadline=Date.now()+options.minutes*60000;
      alarm=setTimeout(expired,options.minutes*60000);
    }
    playing=true;
    run(++epoch);
  }
  function move(delta,automatic=false){
    if(!queue.length||disposed)return;
    interrupt();
    step=0;
    if(automatic&&index===queue.length-1&&options.order!=='repeat'){
      ended=true;
      return stop();
    }
    ended=false;
    if(!automatic||options.order!=='repeat')index=(index+delta+queue.length)%queue.length;
    if(playing)run(epoch);else update();
  }
  async function run(ticket){
    if(ticket!==epoch||!playing||expired())return;
    const {english,chinese,gap,interval,rate}=options;
    const item=queue[index];
    update();
    const last=english+(chinese?1+chinese:0);
    const wait=step===last?interval:step===english?gap:null;
    if(wait!==null){
      timer=setTimeout(()=>{
        if(ticket!==epoch||expired())return;
        if(step===last)move(1,true);
        else{step++;run(ticket);}
      },wait*1000);
      return;
    }
    const zh=step>english;
    let result;
    try{
      result=await audio.speakOffline(zh?item.zh:speechText(item),{lang:zh?'zh-CN':'en-US',rate});
    }catch{result='error';}
    if(ticket!==epoch||expired())return;
    if(result!=='done'){
      pause();
      if(result==='cancelled')notify('播放已中断，点播放继续');
      return;
    }
    step++;
    run(ticket);
  }
  function load({bookId:id,range:source='book',rows,filtered=[],lookup,settings={},resume=false}){
    if(disposed||!id)throw Error('词书不可用');
    const list=radioRange(rows,filtered,lookup,source);
    if(!list.length){
      // An empty filter cannot leave the previous item playable via MediaSession.
      interrupt();
      clearTimeout(alarm);
      queue=[];
      index=step=deadline=0;
      playing=ended=false;
      bookId=id;
      range=source;
      try{if(media){media.metadata=null;media.playbackState='none';}}catch{}
      onChange(snapshot());
      notify('当前范围没有可播放的词条');
      return false;
    }
    const saved=resume?checkpoint():null;
    const old=saved?.bookId===id&&saved.range===source?saved:null;
    const config={...radioDefaults,...old?.options,...settings};
    for(const [k,min,max] of [['english',1,5],['chinese',0,3],['gap',0,10],['interval',0,10]]){
      if(!Number.isFinite(config[k])||config[k]<min||config[k]>max||
        (['english','chinese'].includes(k)&&!Number.isInteger(config[k])))config[k]=radioDefaults[k];
    }
    if(![0.8,1,1.2].includes(config.rate))config.rate=1;
    if(![0,15,30,60].includes(config.minutes))config.minutes=0;
    if(!['sequence','random','repeat'].includes(config.order))config.order='sequence';
    interrupt();clearTimeout(alarm);deadline=0;playing=ended=false;
    options=config;bookId=id;range=source;queue=list.slice();
    // Recreate shuffle order from a seed instead of serializing a large dictionary.
    seed=Number.isInteger(old?.seed)?old.seed:Math.floor(Math.random()*4294967296);
    if(config.order==='random'){
      let state=seed;
      for(let i=queue.length-1;i>0;i--){
        state=(Math.imul(1664525,state)+1013904223)>>>0;
        const j=Math.floor(state/4294967296*(i+1));
        [queue[i],queue[j]]=[queue[j],queue[i]];
      }
    }
    index=old&&!old.ended?queue.findIndex(w=>w.wordKey===old.wordKey):-1;
    const last=config.english+(config.chinese?1+config.chinese:0);
    const samePattern=old?.options?.english===config.english&&old?.options?.chinese===config.chinese;
    step=index>=0&&samePattern&&Number.isInteger(old.step)&&old.step>=0&&old.step<=last?old.step:0;
    if(index<0)index=0;
    update();
    return true;
  }
  const next=()=>move(1),previous=()=>move(-1);
  const handlers={play,pause,stop,nexttrack:next,previoustrack:previous};
  function bind(enable){
    for(const [action,fn] of Object.entries(handlers)){
      try{media?.setActionHandler(action,enable?fn:null);}catch{}
    }
  }
  function visibility(){
    if(host.document?.hidden){if(queue.length)save();return;}
    expired();
  }
  function leave(){if(queue.length)pause();}
  function destroy(){
    if(disposed)return;
    disposed=true;
    if(queue.length)stop();
    bind(false);
    try{if(media){media.metadata=null;media.playbackState='none';}}catch{}
    host.document?.removeEventListener('visibilitychange',visibility);
    host.removeEventListener?.('pagehide',leave);
  }
  bind(true);
  host.document?.addEventListener('visibilitychange',visibility);
  host.addEventListener?.('pagehide',leave);
  return {load,play,pause,stop,next,previous,destroy,snapshot,checkpoint};
}

export { createRadioPlayer, radioRange, radioDefaults };
