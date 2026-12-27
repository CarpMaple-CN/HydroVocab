// Use a device-local English voice only. A future Capacitor adapter may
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
  function stop() {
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
  }
  function play(item, state=()=>{}) {
    const text=speechText(item);
    const toggle=active && active.id===item?.id;
    stop();
    if (toggle || !text) return;
    const job=active={id:item.id,state};
    state(true);
    function finish(message) {
      if (job!==active) return;
      stop();
      if (message) notify(message);
    }
    function fallback() {
      if (job!==active || job.native) return;
      job.detach?.();
      clearTimeout(job.timer);
      if (typeof adapter?.speakOffline !== 'function' || typeof adapter.stop !== 'function') {
        finish('没有可用的离线英语语音，请检查系统语音包或更换支持朗读的浏览器');
        return;
      }
      job.native=true;
      job.timer=setTimeout(()=>finish('朗读超时，请检查系统语音设置'),20000);
      Promise.resolve().then(()=>{
        if (active===job) return adapter.speakOffline({text,lang:'en-US',rate:0.9});
      }).then(()=>finish(),()=>finish('离线朗读失败，请检查英语语音包'));
    }
    function speak() {
      if (active!==job || job.native || job.utterance) return;
      try {
        const voices=job.synth.getVoices().filter(v=>v.localService===true && /^en([-_]|$)/i.test(v.lang));
        const voice=voices.find(v=>/^en[-_]US$/i.test(v.lang)) || voices.find(v=>v.default) || voices[0];
        if (!voice) return;
        clearTimeout(job.timer);
        job.detach?.();
        const u=job.utterance=new host.SpeechSynthesisUtterance(text);
        u.voice=voice;
        u.lang=voice.lang;
        u.rate=0.9;
        u.onend=()=>{ if (!job.native) finish(); };
        u.onerror=fallback;
        job.timer=setTimeout(()=>finish('朗读超时，请检查系统语音设置'),20000);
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
  }
  return {play,stop};
}

export { createAudio, speechText };
