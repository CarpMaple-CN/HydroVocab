// Bind a private D1 database as DB. Run setup once, then issue one invitation
// per student from a trusted administrative environment. No public admin route.
import {decode} from '../assets/js/schema.js';
import {createWordProgress} from '../assets/js/wordProgress.js';
import {wordKey} from '../assets/js/vocabManager.js';
import {merge,bookPreferences} from '../assets/js/storage.js';
import vocabulary from '../data/vocabulary.json' with {type:'json'};

// Resolve the same aliases as Android without accepting a client-supplied ID map.
const legacy=new Map(vocabulary.items.map(w=>[w.id,wordKey(w.en,w.kind,w.caseSensitive)]));
const byWord=new Map([...legacy].map(([id,key])=>[key,id]));
const {ids}=createWordProgress({
  wordKeyForLegacyId:id=>legacy.get(id),legacyIdForWordKey:key=>byWord.get(key)
});

// Keep the archive envelope valid for clients that predate book preferences.
// In D1 both parts are written together under the same revision guard.
function unpack(raw){
  if(!raw)return {archive:null};
  const {bookPreferences:prefs,...archive}=JSON.parse(raw);
  return prefs===undefined?{archive}:{archive,bookPreferences:bookPreferences(prefs)};
}
const enc=new TextEncoder();
const limit=1500000;
const hex=b=>Array.from(new Uint8Array(b),v=>v.toString(16).padStart(2,'0')).join('');
const random=n=>hex(crypto.getRandomValues(new Uint8Array(n)));
const digest=async (role,value)=>hex(await crypto.subtle.digest('SHA-256',enc.encode(role+'/'+value)));
const sql=(db,q,...params)=>db.prepare(q).bind(...params);
const tables=[
 'CREATE TABLE IF NOT EXISTS invitations (hash TEXT PRIMARY KEY NOT NULL)',
 'CREATE TABLE IF NOT EXISTS learners (id TEXT PRIMARY KEY NOT NULL, invite TEXT UNIQUE NOT NULL, recovery TEXT UNIQUE NOT NULL, revision INTEGER NOT NULL DEFAULT 0, archive TEXT)',
 'CREATE TABLE IF NOT EXISTS devices (hash TEXT PRIMARY KEY NOT NULL, learner TEXT NOT NULL, expires INTEGER NOT NULL)'
];
export async function setup(db){
  for(const q of tables) await db.prepare(q).run();
}
export async function issue(db){
  const code=random(16);
  await sql(db,'INSERT INTO invitations VALUES (?)',await digest('invite',code)).run();
  return code;
}
function requireThat(ok,status=400){
  if(!ok) throw new Response(null,{status});
}
async function readBody(req){
  requireThat(req.body && req.headers.get('content-type')?.split(';')[0]==='application/json',415);
  const reader=req.body.getReader();
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let size=0,text='';
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done) break;
      size+=value.length;
      if(size>limit){await reader.cancel();requireThat(false,413);}
      text+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode());
  }catch(e){if(e instanceof Response) throw e;requireThat(false);}
}
async function handle(req,db){
  const path=new URL(req.url).pathname;
  const credential=req.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{32}|[a-f0-9]{64})$/)?.[1];
  requireThat(credential,401);
  if(req.method==='POST' && (path==='/join'||path==='/recover')){
    requireThat(credential.length===32,401);
    const join=path==='/join';
    // Before joining the client generates and saves 16 secure random bytes as hex.
    // If the response is lost, /recover still works without another invitation.
    const recovery=join?(await readBody(req))?.recovery:credential;
    requireThat(typeof recovery==='string' && /^[a-f0-9]{32}$/.test(recovery));
    requireThat(!join || recovery!==credential);
    const hash=await digest('recovery',recovery);
    if(join){
      // A UNIQUE constraint consumes the invitation atomically even under races.
      const row=await sql(db,`INSERT OR IGNORE INTO learners(id,invite,recovery)
        SELECT ?,hash,? FROM invitations WHERE hash=? RETURNING id`,
        random(16),hash,await digest('invite',credential)).first();
      requireThat(row,401);
    }
    const token=random(32);
    const expires=Date.now()+90*86400000;
    const device=await sql(db,`INSERT INTO devices(hash,learner,expires)
      SELECT ?,id,? FROM learners WHERE recovery=? RETURNING learner`,
      await digest('device',token),expires,hash).first();
    requireThat(device,401);
    return {id:device.learner,token,expires};
  }
  requireThat(credential.length===64,401);
  const key=await digest('device',credential);
  if(req.method==='DELETE' && path==='/session'){
    await sql(db,'DELETE FROM devices WHERE hash=?',key).run();
    return {signedOut:true};
  }
  requireThat(path==='/archive' && ['GET','PUT'].includes(req.method),404);
  const auth='SELECT learner FROM devices WHERE hash=? AND expires>?';
  const account=await sql(db,'SELECT id,revision,archive FROM learners WHERE id=('+auth+')',key,Date.now()).first();
  requireThat(account,401);
  const saved=unpack(account.archive);
  const previous=saved.archive;
  if(req.method==='GET') return {id:account.id,revision:account.revision,...saved};
  const body=await readBody(req);
  requireThat(body?.id===account.id,403);
  requireThat(body.revision===account.revision,409);
  let next,prefs=saved.bookPreferences;
  try{
    if(Object.hasOwn(body,'bookPreferences')){
      const candidate=bookPreferences(body.bookPreferences);
      if(!prefs||candidate.updatedAt>prefs.updatedAt)prefs=candidate;
    }
    const doc=body.archive;
    if(doc.app!=='HydroVocab'||doc.schemaVersion!==2||!doc.settings) throw Error();
    const {progress,settings}=decode(doc,ids);
    const combined=previous?merge(decode(previous,ids).progress,progress):progress;
    if(previous && Date.parse(progress.updatedAt)>Date.parse(combined.updatedAt)) combined.updatedAt=progress.updatedAt;
    next={app:'HydroVocab',schemaVersion:2,exportedAt:new Date().toISOString(),progress:combined,settings};
    decode(next,ids);
  }catch{requireThat(false,422);}
  const payload=JSON.stringify({...next,bookPreferences:prefs});
  requireThat(enc.encode(payload).length<=limit,413);
  const written=await sql(db,`UPDATE learners SET archive=?,revision=revision+1
    WHERE id=? AND revision=? AND id=(${auth}) RETURNING revision`,
    payload,account.id,account.revision,key,Date.now()).first();
  requireThat(written,409);
  return {id:account.id,revision:written.revision,archive:next,bookPreferences:prefs};
}
export default {
  async fetch(req,env){
    const headers={'Cache-Control':'no-store','Vary':'Origin'};
    const origin=req.headers.get('Origin');
    if(origin && origin!=='https://localhost') return new Response(null,{status:403,headers});
    if(origin) headers['Access-Control-Allow-Origin']=origin;
    if(req.method==='OPTIONS') return new Response(null,{status:204,headers:{...headers,
      'Access-Control-Allow-Headers':'Authorization, Content-Type',
      'Access-Control-Allow-Methods':'GET, POST, PUT, DELETE'}});
    try{return Response.json(await handle(req,env.DB),{headers});}
    catch(e){return Response.json({error:'request_failed'},{headers,status:e instanceof Response?e.status:500});}
  }
};
