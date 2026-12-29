// Fetch the original upstream GPL-3.0 distribution. Only the exact pinned
// archive may supply executable bytes, including after an IndexedDB restart.
const filename='@echogarden/espeak-ng-emscripten/-/espeak-ng-emscripten-0.3.5.tgz';
const sources=['registry.npmmirror.com','registry.npmjs.org'].map(h=>'https://'+h+'/'+filename);
const hash='6b0bac048e123de9a690e3fe79346ed377c18797e9b09c3e0d8761a3ac00abe6';
const size=12528264;

async function bounded(stream,limit,progress=()=>{}){
  const reader=stream.getReader(),out=new Uint8Array(limit);
  let offset=0;
  try{
    while(true){
      const {value,done}=await reader.read();
      if(done)return out.subarray(0,offset);
      if(offset+value.length>limit)throw Error('语音包过大');
      out.set(value,offset);offset+=value.length;progress(offset);
    }
  }finally{reader.cancel().catch(()=>{});}
}
async function verify(bytes){
  if(bytes?.length!==size)throw Error('语音包不完整');
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  if(Array.from(digest,n=>n.toString(16).padStart(2,'0')).join('')!==hash)
    throw Error('语音包校验失败，请重新下载官方文件');
}
async function unpack(bytes){
  await verify(bytes);
  const raw=await bounded(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),26000000);
  const decode=new TextDecoder();
  let js,data;
  for(let pos=0;pos+512<=raw.length&&raw[pos];){
    const field=(offset,length)=>decode.decode(raw.subarray(pos+offset,pos+offset+length)).split('\0')[0];
    const name=field(0,100),length=parseInt(field(124,12),8);
    pos+=512;
    if(name==='package/espeak-ng.js')js=decode.decode(raw.subarray(pos,pos+length));
    if(name==='package/espeak-ng.data')data=raw.slice(pos,pos+length);
    pos+=Math.ceil(length/512)*512;
  }
  if(!js||!data)throw Error('语音包缺少引擎或词典');
  return {js,data};
}

function localPack(value){
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open('hydrovocab.offlineSpeech',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('packages');
    request.onerror=()=>reject(request.error);
    request.onblocked=()=>reject(Error('请关闭其他 HydroVocab 页面后重试'));
    request.onsuccess=()=>{
      const db=request.result;
      const tx=db.transaction('packages',value?'readwrite':'readonly');
      const store=tx.objectStore('packages');
      const op=value?store.put(value,hash):store.get(hash);
      tx.oncomplete=()=>resolve(op.result);
      tx.onabort=()=>reject(tx.error);
      db.close();
    };
  });
}

// Keep synthesis off the UI thread. The worker receives text only from this device.
const workerCode=`
let speaker;
self.onmessage=async ({data:m})=>{
  try{
    if(m.data){
      const engine=await Module({getPreloadedPackage:()=>m.data});
      speaker=new engine.eSpeakNGWorker();
      postMessage({ready:true});
      return;
    }
    const parts=[];
    if(speaker.set_voice('',m.lang,0,0,0)!==0)throw Error();
    speaker.set_rate(Math.round(170*m.rate));
    speaker.synthesize(m.text,a=>{if(a.length)parts.push(a);return false;});
    const pcm=new Float32Array(parts.reduce((n,a)=>n+a.length,0));
    let i=0;
    for(const a of parts)for(const sample of a)pcm[i++]=sample/32768;
    if(!i)throw Error();
    postMessage({pcm,hz:speaker.get_samplerate()},[pcm.buffer]);
  }catch{postMessage({failed:true});}
};`;

async function boot(bytes){
  const {js,data}=await unpack(bytes);
  // A classic blob worker also runs from file: pages with an opaque origin.
  const classic=js.replaceAll('import.meta.url','self.location.href').replace('export default Module;','');
  const url=URL.createObjectURL(new Blob([classic,'\n',workerCode],{type:'text/javascript'}));
  let worker;
  try{
    worker=new Worker(url);
    async function send(payload,transfer=[]){
      return new Promise((resolve,reject)=>{
        const fail=()=>{clearTimeout(timer);reject(Error('语音合成失败，请检查 WebView 版本'));};
        const timer=setTimeout(fail,15000);
        worker.onerror=fail;
        worker.onmessage=({data})=>{clearTimeout(timer);if(data.failed)fail();else resolve(data);};
        worker.postMessage(payload,transfer);
      });
    }
    await send({data:data.buffer},[data.buffer]);
    for(const [lang,text] of [['cmn','水'],['en-us','water']]){
      const result=await send({lang,text,rate:1});
      if(!result.pcm.some(x=>x!==0))throw Error('离线语音自检失败');
    }
    return {send,close:()=>worker.terminate()};
  }catch(e){worker?.terminate();throw e;}
  finally{URL.revokeObjectURL(url);}
}

function createVoicePack({changed=()=>{}}={}){
  let installed=false,busy=false,status='正在检查语音包',engine,context,active,epoch=0;
  let serial=Promise.resolve();
  const state=()=>({installed,busy,status});
  function report(s){status=s;changed(state());}
  const ready=localPack().then(async bytes=>{
    if(bytes){await verify(bytes);installed=true;}
    report(installed?'中英文离线包已安装':'未安装 · 可下载或导入原包');
  }).catch(()=>report('无法读取语音包，请检查本地存储或重新安装'));
  function unlock(){
    try{
      context??=new AudioContext();
      if(context.state==='suspended')context.resume().catch(()=>{});
    }catch{}
  }
  function stop(){
    epoch++;
    if(active){active.source.stop();active.finish();active=null;}
  }
  async function install(file){
    if(busy)return;
    busy=true;
    report('准备安装…');
    let candidate;
    try{
      await ready;
      if(!globalThis.DecompressionStream||!globalThis.Worker||!globalThis.crypto?.subtle)
        throw Error('当前浏览器不支持离线包，请升级 Android WebView 或 Chrome');
      let bytes;
      if(file){
        if(file.size!==size)throw Error('请选择 0.3.5 版原始 tgz 文件，无需解压');
        bytes=new Uint8Array(await file.arrayBuffer());
      }else{
        for(const [i,url] of sources.entries()){
          const controller=new AbortController();
          const timeout=setTimeout(()=>controller.abort(),90000);
          try{
            report('连接下载线路 '+(i+1)+'…');
            const res=await fetch(url,{credentials:'omit',signal:controller.signal,referrerPolicy:'no-referrer'});
            if(!res.ok)continue;
            const raw=await bounded(res.body,size,n=>report('正在下载 '+Math.floor(100*n/size)+'%'));
            await verify(raw);
            bytes=raw;break;
          }catch{/* Try the next public registry. */}finally{clearTimeout(timeout);}
        }
        if(!bytes)throw Error('下载失败，请改用本地文件安装');
      }
      report('校验并试听中英文引擎…');
      candidate=await boot(bytes);
      await localPack(bytes);
      stop();
      engine?.close();engine=candidate;candidate=null;installed=true;
      report('已安装 · 英语、普通话自检通过');
    }catch(e){
      report(e.name==='QuotaExceededError'?'存储空间不足，原语音包保留':e.message||'安装失败');
    }finally{candidate?.close();busy=false;changed(state());}
  }
  function speakOffline({text,lang,rate}){
    stop();
    const ticket=epoch;
    const task=serial.then(async()=>{
      await ready;
      if(!installed)throw Error('请先安装语音包');
      if(ticket!==epoch)return;
      unlock();
      if(!context||context.state!=='running')throw Error('请点按播放以启用声音');
      if(!engine)engine=await boot(await localPack());
      for(const chunk of text.match(/[\s\S]{1,240}/gu)||[]){
        if(ticket!==epoch)return;
        const {pcm,hz}=await engine.send({lang:lang==='zh-CN'?'cmn':'en-us',text:chunk,rate});
        if(ticket!==epoch)return;
        const buffer=context.createBuffer(1,pcm.length,hz);
        buffer.copyToChannel(pcm,0);
        const source=context.createBufferSource();
        source.buffer=buffer;source.connect(context.destination);
        await new Promise(resolve=>{
          active={source,finish:resolve};
          source.onended=()=>{if(active?.source===source)active=null;resolve();};
          source.start();
        });
      }
    });
    serial=task.catch(()=>{engine?.close();engine=null;});
    return task;
  }
  return {state,install,unlock,stop,speakOffline,ready};
}
export { createVoicePack };
