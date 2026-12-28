// Use a device-local voice only. A future Capacitor adapter may
// implement speakOffline({text,lang,rate}) and stop(), with no network fallback.
const readings = new Map([
  ['0.1','zero point one'], ['0.01','zero point zero one'],
  ['10.35','ten point three five'], ['1/2','one half'],
  ['1/3','one third'], ['1/4','one quarter'],
  ['3%','three percent'], ['0.2%','zero point two percent'],
  ['X²','X squared'], ['y³','Y cubed'], ['aⁿ','A to the power of N'],
  ['³√a','the cube root of A'], ['ⁿ√a','the nth root of A']
]);

function speechText(item) {
  if (!item?.en) return '';
  const en = item.en.trim();
  if (item.kind === 'reading') {
    return readings.get(en) || (item.zh || '').split(/[;；]/)[0].trim();
  }
  return en.replace(/\s*\(=\s*et cetera\)/i, '')
    .replace(/^etc\.$/i,'et cetera').replace(/^lb \(.*\)$/i,'pound')
    .replace(/^vs\.$/i,'versus').replace(/^i\.e\.$/i,'I E').replace(/^e\.g\.$/i,'E G')
    .replace(/\bTDS\b/g,'T D S').replace(/\s+[=/]\s+/g, ', ')
    .replace(/[()]/g,' ').replace(/\.{3}/g,'').replace(/\s+/g,' ').trim();
}

function createAudio({host=globalThis, adapter=null, notify=()=>{}}={}) {
  let active=null;
  function endJob(result) {
    const job=active;
    if (!job) return;
    active=null;
    clearTimeout(job.timer);
    job.detach?.();
    try {
      if (job.native) Promise.resolve(adapter.stop()).catch(()=>{});
      else if (job.utterance) job.synth.cancel();
    } catch { /* A detached WebView may already have released its engine. */ }
    job.state(false);
    job.resolve(result);
  }
  function stop(){endJob("cancelled");}
  function play(item, state=()=>{}) {
    if(active?.card && active.id===item?.id) return stop();
    return speakOffline(speechText(item),{state,id:item?.id,card:true,rate:0.9});
  }
  function speakOffline(text,{lang='en-US',rate=1,state=()=>{},id,card=false}={}) {
    stop();
    if(!text || !['en-US','zh-CN'].includes(lang))return Promise.resolve('error');
    const language=lang==='zh-CN'?'中文':'英语';
    const timeout=Math.max(20000, text.length*500);
    return new Promise(resolve=>{
      const job=active={id,state,card,resolve};
      state(true);
      function finish(message) {
        if (job!==active) return;
        endJob(message?'error':'done');
        if (message) notify(message);
      }
      function fallback() {
        if (job!==active || job.native) return;
        job.detach?.();
        clearTimeout(job.timer);
        if (typeof adapter?.speakOffline !== 'function' || typeof adapter.stop !== 'function') {
          finish('缺少离线'+language+'语音，请检查系统语音包');
          return;
        }
        job.native=true;
        job.timer=setTimeout(()=>finish('朗读超时，请检查系统语音设置'),timeout);
        Promise.resolve().then(()=>{
          if (active===job) return adapter.speakOffline({text,lang,rate});
        }).then(()=>finish(),()=>finish('离线朗读失败，请检查'+language+'语音包'));
      }
      function speak() {
        if (active!==job || job.native || job.utterance) return;
        try {
          const voices=job.synth.getVoices().filter(v=>v.localService===true && v.lang.split(/[-_]/)[0].toLowerCase()===lang.slice(0,2));
          const voice=voices.find(v=>v.lang.replace('_','-').toLowerCase()===lang.toLowerCase()) || voices.find(v=>v.default) || voices[0];
          if (!voice) return;
          clearTimeout(job.timer);
          job.detach?.();
          const u=job.utterance=new host.SpeechSynthesisUtterance(text);
          u.voice=voice;
          u.lang=voice.lang;
          u.rate=rate;
          u.onend=()=>{ if (!job.native) finish(); };
          u.onerror=fallback;
          job.timer=setTimeout(()=>finish('朗读超时，请检查系统语音设置'),timeout);
          job.synth.speak(u);
        } catch { fallback(); }
      }
      try {
        job.synth=host.speechSynthesis;
        if (!job.synth?.speak || !host.SpeechSynthesisUtterance) return fallback();
        // Chromium can return an empty list until voiceschanged fires.
        job.timer=setTimeout(fallback,1500);
        job.detach=()=>job.synth.removeEventListener?.('voiceschanged',speak);
        job.synth.addEventListener?.('voiceschanged',speak);
        speak();
      } catch { fallback(); }
    });
  }
  return {play,stop,speakOffline};
}

export { createAudio, speechText };
