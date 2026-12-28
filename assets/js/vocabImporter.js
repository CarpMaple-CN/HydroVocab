import { normalizeItems, wordKey } from './vocabManager.js';

const maxBytes=12*1024*1024;
const aliases=new Map(Object.entries({
  word:'en',english:'en',英文:'en',单词:'en',meaning:'zh',translation:'zh',chinese:'zh',
  释义:'zh',中文:'zh',中文释义:'zh',音标:'phonetic',词性:'pos',标签:'tags',tag:'tags',
  例句:'example',例句列表:'examples',专业例句:'professionalexamples',
  熟词僻义:'raremeanings',易混辨析:'confusablenotes',易混词:'confusables',词形:'forms'
}));
const labels=new Map([['高频','high_frequency'],['高频词','high_frequency'],['大纲','syllabus'],
  ['大纲词','syllabus'],['专业','professional'],['易混词','confusable'],['熟词僻义','polysemy']]);
const field=s=>aliases.get(s.trim().toLowerCase())||s.trim().toLowerCase();
function requireImport(ok,message){if(!ok)throw Error(message);}

// Preserve quoted commas, escaped quotes and multiline CSV fields.
function csvRows(text){
  const rows=[];
  let row=[],cell='',quoted=false,closed=false,line=1,start=1;
  for(let i=0;i<=text.length;i++){
    const c=text[i]??'\n';
    if(quoted){
      if(c==='"'){
        if(text[i+1]==='"'){cell+='"';i++;}else{quoted=false;closed=true;}
      }else{cell+=c;if(c==='\n')line++;}
    }else if(c===','||c==='\n'){
      requireImport(row.length<64,'CSV 列数过多');
      row.push(cell.trim());cell='';closed=false;
      if(c==='\n'){
        if(row.some(Boolean))rows.push([start,row]);
        requireImport(rows.length<=100001,'词条超过十万条');
        row=[];start=++line;
      }
    }else if(closed){requireImport(!c.trim(),'CSV 第 '+line+' 行引号后有多余内容');}
    else if(c==='"'&&!cell.trim()){quoted=true;cell='';}
    else cell+=c;
  }
  requireImport(!quoted,'CSV 存在未闭合的引号');
  return rows;
}

function columns(c){
  if(c.length===2)return {en:c[0],zh:c[1]};
  if(c.length===3)return {en:c[0],phonetic:c[1],zh:c[2]};
  if(c.length===4||c.length===5)return {en:c[0],phonetic:c[1],pos:c[2],zh:c[3],tags:c[4]};
  return null;
}
function parseLine(s){
  if(s.includes('\t'))return columns(s.split('\t').map(t=>t.trim()));
  if(s.includes(',')&&!/[\u3400-\u9fff]/u.test(s.split(',')[0]))return columns(csvRows(s)[0]?.[1]||[]);
  const match=s.match(/^(.+?)\s+(?=[\u3400-\u9fff])(.+)$/u)||s.match(/^(\S+)\s+(.+)$/u);
  return match?{en:match[1],zh:match[2]}:null;
}
// Extra fields remain local dictionary data. Never import foreign progress IDs.
const extraFields=['example','examples','professionalExamples','rareMeanings','confusableNotes','forms'];
function extraText(value,name){
  if(value==null||value==='')return [];
  const list=Array.isArray(value)?value:[value];
  requireImport(list.length<=32,name+' 最多 32 条');
  return list.map(text=>{
    requireImport(typeof text==='string'&&text.length<=(name==='forms'?256:4096),
      name+' 需要文本或文本数组');
    return text.normalize('NFC').trim().replace(/\s+/gu,' ');
  }).filter(Boolean);
}
function cleanEntry(input){
  requireImport(input&&typeof input==='object'&&!Array.isArray(input),'缺少英文或释义');
  const row={};
  for(const [k,v] of Object.entries(input)){
    const name=field(k);
    if(['en','zh','pos','phonetic','tags','kind','casesensitive','confusables'].includes(name)||
      extraFields.some(k=>k.toLowerCase()===name))row[name]=v;
  }
  let tags=row.tags??[];
  if(typeof tags==='string')tags=tags.split(/[;；,，|\s]+/u).filter(Boolean);
  requireImport(Array.isArray(tags)&&tags.every(t=>typeof t==='string'),'标签格式错误');
  const entry={tags:tags.map(t=>labels.get(t.trim())||t.trim().toLowerCase())};
  for(const k of ['en','zh','pos','phonetic']){
    const v=row[k]??'';
    requireImport(typeof v==='string'&&v.length<=4096,'字段格式错误');
    entry[k]=v.trim().replace(/\s+/gu,' ');
  }
  requireImport(entry.en&&entry.zh,'英文或释义为空');
  entry.kind=row.kind??(entry.en.includes(' ')?'phrase':'word');
  entry.caseSensitive=row.casesensitive??false;
  for(const name of extraFields){
    const values=extraText(row[name.toLowerCase()],name);
    if(name==='confusableNotes'){
      const references=extraText(row.confusables,'confusables');
      values.push(...references.filter(t=>!/^hv-\d+$/.test(t)));
      requireImport(values.length<=32,'易混辨析最多 32 条');
    }
    if(!values.length)continue;
    if(name==='example'){
      requireImport(values.length===1,'多条例句请使用 examples');
      entry.example=values[0];
    }else entry[name]=[...new Set(values)];
  }
  return normalizeItems('custom-preview',[entry])[0];
}
function parseVocab(text,format){
  requireImport(typeof text==='string'&&new TextEncoder().encode(text).length<=maxBytes,'文件超过 12 MB 或格式无效');
  text=text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n');
  const items=[],seen=new Set(),errors=[];
  let duplicates=0,invalid=0,name='';
  function accept(line,read){
    requireImport(items.length+duplicates+invalid<100000,'词条超过十万条');
    try{
      const {id,bookId,...entry}=cleanEntry(read());
      if(seen.has(entry.wordKey)){duplicates++;return;}
      seen.add(entry.wordKey);items.push(entry);
    }catch(e){invalid++;if(errors.length<30)errors.push({line,reason:e.message});}
  }
  switch(format.toLowerCase()){
    case 'json':{
      const data=JSON.parse(text),rows=Array.isArray(data)?data:data?.items;
      requireImport(Array.isArray(rows),'JSON 需要数组或 items 数组');
      if(typeof data.name==='string')name=data.name.slice(0,100);
      rows.forEach((r,i)=>accept(i+1,()=>r));break;
    }
    case 'csv':{
      const rows=csvRows(text);
      const header=rows[0]?.[1].map(field)||[];
      const named=header.includes('en')&&header.includes('zh');
      if(named){requireImport(new Set(header).size===header.length,'CSV 表头重复');rows.shift();}
      for(const [line,c] of rows)accept(line,()=>{
        if(!named)return columns(c);
        requireImport(c.length===header.length,'列数与表头不一致');
        return Object.fromEntries(header.map((h,i)=>[h,c[i]]));
      });
      break;
    }
    case 'txt':
      for(const [i,line] of text.split('\n').entries())if(line.trim())accept(i+1,()=>parseLine(line.trim()));
      break;
    default:throw Error('仅支持 JSON、CSV 或 TXT');
  }
  return {name,items,total:items.length,preview:items.slice(0,3),duplicates,invalid,errors};
}
async function readVocabFile(file){
  requireImport(file.size<=maxBytes,'文件超过 12 MB');
  const format=file.name.split('.').pop().toLowerCase();
  const result=parseVocab(new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()),format);
  return {...result,name:result.name||file.name.replace(/\.[^.]+$/,'').slice(0,100)};
}
// Called only after the user accepts the preview. Ignore external IDs and scopes.
async function commitVocab(db,preview,name,defaults=[]){
  requireImport(preview.items.length&&defaults.every(t=>['syllabus','high_frequency'].includes(t)),'请检查词条及默认标签');
  const id='custom-'+Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
  const items=preview.items.map(w=>({...w,tags:[...new Set([...w.tags,...defaults])]}));
  return db.addCustom({schemaVersion:1,id,version:'1',scope:db.scope,name:name.trim(),items});
}
function exportVocab(book){
  requireImport(/^custom-[a-z0-9-]+$/.test(book?.id),'仅支持导出自定义词书');
  const items=book.items.map(row=>{
    const {en,zh,phonetic,pos,tags,kind,caseSensitive}=row;
    const extra=Object.fromEntries(extraFields.filter(k=>Object.hasOwn(row,k)).map(k=>[k,row[k]]));
    return {...extra,
    en,zh,phonetic,pos,tags,kind,caseSensitive,wordKey:wordKey(en,kind,caseSensitive)};
  });
  const json=JSON.stringify({schemaVersion:1,name:book.name,items});
  requireImport(new TextEncoder().encode(json).length<=maxBytes,'导出文件过大，请拆分词书');
  return json;
}
export { parseVocab, readVocabFile, commitVocab, exportVocab };

