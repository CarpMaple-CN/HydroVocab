import { createNetwork, decodeText } from './network.js';
import { CONFIG } from './config.js';
import { compareVersions } from './updater.js';
import { createVocabManager, normalizeItems, validateCatalog, vocabScope } from './vocabManager.js';

function checkBook(ok,code='INVALID_BOOK'){
  if(!ok) throw Object.assign(new Error(code),{code});
}
const cloneBook=value=>JSON.parse(JSON.stringify(value));

// Keep every profile's book list and custom content separate from progress and credentials.
function createVocabDatabase({channel,profileId,catalog,builtin,network=createNetwork(),
  publicKey=CONFIG.updates.publicKey,factory=()=>globalThis.indexedDB}){
  const scope=vocabScope(channel,profileId);
  const bundled=cloneBook(catalog);
  validateCatalog(bundled);
  const name=scope+'.books';
  const custom=id=>typeof id==='string' && /^custom-[a-z0-9-]{1,56}$/.test(id);
  function transact(write,work){
    return new Promise((resolve,reject)=>{
      let db,tx,result,done=false;
      function finish(error){
        if(done)return;
        done=true;
        clearTimeout(timer);
        if(error && tx){try{tx.abort();}catch{}}
        db?.close();
        if(error) reject(error);else resolve(result);
      }
      const timer=setTimeout(()=>finish(new Error('BOOK_DB_TIMEOUT')),10000);
      try{
        const req=factory().open(name,1);
        req.onblocked=()=>finish(new Error('BOOK_DB_BLOCKED'));
        req.onerror=()=>finish(req.error);
        req.onupgradeneeded=()=>{
          if(done){req.transaction.abort();return;}
          req.result.createObjectStore('books');
          req.result.createObjectStore('meta');
        };
        req.onsuccess=()=>{
          db=req.result;
          if(done){db.close();return;}
          const guard=fn=>()=>{try{fn();}catch(e){finish(e);}};
          guard(()=>{
            tx=db.transaction(['books','meta'],write?'readwrite':'readonly');
            tx.onabort=()=>finish(tx.error||new Error('BOOK_DB_ABORT'));
            tx.oncomplete=()=>finish();
            work(tx.objectStore('books'),tx.objectStore('meta'),v=>{result=v;},guard);
          })();
        };
      }catch(e){finish(e);}
    });
  }
  function latest(stored){
    return stored && compareVersions(stored.catalogVersion,bundled.catalogVersion)>=0 ? stored : bundled;
  }
  async function directory(){
    return transact(false,(_,meta,set,guard)=>{
      const r=meta.get('catalog');
      r.onsuccess=guard(()=>set(cloneBook(latest(r.result))));
    });
  }
  async function refreshCatalog(){
    checkBook(publicKey && globalThis.crypto?.subtle,'NO_TRUST_KEY');
    const key=await crypto.subtle.importKey('spki',Uint8Array.from(atob(publicKey),c=>c.charCodeAt(0)),
      {name:'RSA-PSS',hash:'SHA-256'},false,['verify']);
    const beforeRefresh=await directory();
    let unchanged=false;
    const next=await network.first(async get=>{
      const [raw,sig]=await Promise.all([get('catalog.json'),get('catalog.sig')]);
      const signature=Uint8Array.from(atob(decodeText(sig).trim()),c=>c.charCodeAt(0));
      checkBook(await crypto.subtle.verify({name:'RSA-PSS',saltLength:32},key,signature,raw),'SIGNATURE');
      const data=JSON.parse(decodeText(raw));
      for(const entry of validateCatalog(data).values())compareVersions(entry.version,'0');
      const delta=compareVersions(data.catalogVersion,beforeRefresh.catalogVersion);
      if(delta===0)unchanged=true;
      checkBook(delta>0,'STALE_CATALOG');
      return data;
    }).catch(error=>{
      if(unchanged)return beforeRefresh;
      throw error;
    });
    return transact(true,(_,meta,set,guard)=>{
      const r=meta.get('catalog');
      r.onsuccess=guard(()=>{
        const prev=latest(r.result);
        const delta=compareVersions(next.catalogVersion,prev.catalogVersion);
        if(delta<=0){set(cloneBook(prev));return;}
        const old=validateCatalog(prev);
        for(const row of next.books){
          const before=old.get(row.id);
          if(!before || before.builtin || before.status!=='available')continue;
          const cmp=compareVersions(row.version,before.version);
          checkBook(cmp>0 || (cmp===0 && row.sha256===before.sha256),'CATALOG_DOWNGRADE');
        }
        meta.put(next,'catalog');
        set(next);
      });
    });
  }
  function verifyPayload(data,info){
    checkBook(data?.schemaVersion===1 && data.id===info.id && data.version===info.version &&
      data.items?.length===info.total);
    if(custom(info.id))checkBook(data.scope===scope,'PROFILE_MISMATCH');
    normalizeItems(info.id,data.items);
  }
  async function download(id){
    const info=validateCatalog(await directory()).get(id);
    checkBook(info && !info.builtin && info.status==='available','NOT_DOWNLOADABLE');
    // Hash, parse and validate inside the fallback loop; commit only the winning response.
    const payload=await network.first(async get=>{
      const raw=await get(info.path);
      checkBook(raw.length===info.bytes,'SIZE');
      const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',raw));
      checkBook(Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('')===info.sha256,'HASH');
      const data=JSON.parse(decodeText(raw));
      verifyPayload(data,info);
      return data;
    });
    return transact(true,(books,meta,set,guard)=>{
      const r=meta.get('catalog'),prior=books.get(id);
      prior.onsuccess=guard(()=>{
        const current=validateCatalog(latest(r.result)).get(id);
        checkBook(current?.status==='available' && current.version===info.version &&
          current.sha256===info.sha256,'CATALOG_CHANGED');
        if(prior.result){
          const old=prior.result.info;
          const cmp=compareVersions(info.version,old.version);
          checkBook(cmp>0 || (cmp===0 && info.sha256===old.sha256),'BOOK_DOWNGRADE');
        }
        books.put({info,payload},id);
        set(payload);
      });
    });
  }
  function addCustom(input){
    const payload=cloneBook(input);
    checkBook(custom(payload.id) && typeof payload.name==='string' && payload.name.trim() &&
      payload.name.length<=100 && !/[\u0000-\u001f\u007f]/.test(payload.name));
    compareVersions(payload.version,'0');
    const info={id:payload.id,name:payload.name,version:payload.version,total:payload.items?.length};
    verifyPayload(payload,info);
    return transact(true,(books,_,set)=>{
      books.add({info,payload},payload.id);
      set(payload);
    });
  }
  function read(id){
    return transact(false,(books,_,set,guard)=>{
      const r=books.get(id);
      r.onsuccess=guard(()=>set(r.result?.payload ?? null));
    });
  }
  function select(id){
    return transact(true,(books,meta,set,guard)=>{
      const r=books.count(id);
      r.onsuccess=guard(()=>{
        checkBook(id==='hydrovocab'||r.result===1,'BOOK_NOT_INSTALLED');
        meta.put(id,'selected');set(id);
      });
    });
  }
  function remove(id){
    checkBook(typeof id==='string' && id!=='hydrovocab','CANNOT_REMOVE');
    return transact(true,(books,meta,set,guard)=>{
      const r=meta.get('selected');
      r.onsuccess=guard(()=>{
        books.delete(id);
        if(r.result===id)meta.put('hydrovocab','selected');
        set(true);
      });
    });
  }
  // A newer catalog must not invalidate yesterday's offline book. Keep its
  // verified descriptor until a replacement commits; expose latest separately.
  async function restore(){
    const {rows,selected,available}=await transact(false,(books,meta,set,guard)=>{
      const a=meta.get('catalog'),b=meta.get('selected'),c=books.getAll();
      c.onsuccess=guard(()=>set({rows:c.result,selected:b.result,available:cloneBook(latest(a.result))}));
    });
    const effective=validateCatalog(available);
    for(const {info} of rows)if(!custom(info.id))effective.set(info.id,info);
    const manager=createVocabManager({channel,profileId,builtin,selectedBookId:selected,
      catalog:{...available,books:[...effective.values()]}});
    const skipped=[];
    for(const {payload,info} of rows){
      try{manager.install(payload);}catch{skipped.push(info.id);}
    }
    return {manager,available,skipped};
  }
  return Object.freeze({scope,directory,refreshCatalog,download,addCustom,read,select,remove,restore});
}
export { createVocabDatabase };

