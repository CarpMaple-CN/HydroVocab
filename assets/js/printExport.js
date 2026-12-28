import { esc } from './utils.js';
import { filterVocabulary } from './vocabFilter.js';

const paperModes={enZh:'英译汉默写',zhEn:'汉译英拼写',study:'完整释义背诵版'};
const paperRanges={wrong:'历史错词',core:'高频未掌握词',filtered:'当前筛选词表'};

// Keep the sheet self-contained so it works offline in an iframe or a saved HTML file.
const paperCSS=`
@page{size:A4 portrait;margin:14mm 13mm 15mm}
*{box-sizing:border-box}
body{margin:0;background:#e8f2f3;color:#142a30;font:11pt/1.45 Arial,"Microsoft YaHei",sans-serif}
main{max-width:210mm;margin:auto;padding:14mm 13mm;background:white}
section+section{margin-top:14mm;break-before:page;page-break-before:always}
header{border-bottom:1pt solid;padding-bottom:3mm;margin-bottom:4mm;break-after:avoid}
h1{font-size:16pt;margin:0 0 2mm;overflow-wrap:anywhere}
small{font-size:9pt}
.grid{column-count:2;column-gap:9mm;column-rule:.4pt solid #bbb;column-fill:balance}
.entry{break-inside:avoid;page-break-inside:avoid;padding:1.6mm 0 2mm;display:block;overflow-wrap:anywhere}
.num{font-size:9pt;color:#46565a;margin-right:1.8mm;font-variant-numeric:tabular-nums}
.ph{font:10pt/1.4 "Segoe UI",sans-serif;color:#46565a;margin-left:2mm}
.line{display:block;border-bottom:.6pt solid #59696b;height:7mm}
.meaning{margin-top:1mm;white-space:pre-wrap}
.key .entry{padding:1mm 0;border-bottom:.4pt dotted #aaa}
@media screen and (max-width:600px){main{padding:12px}.grid{column-gap:14px}body{font-size:10pt}h1{font-size:14pt}}
@media print{body,main{background:white;color:black}main{padding:0;max-width:none}section+section{margin:0}.ph,.num{color:#222}}
`;

function paperRows({rows,filtered=rows,lookup,range='filtered'}){
  if(range==='filtered')return filtered;
  if(range==='core')return filterVocabulary(rows,lookup,{tags:['high_frequency'],unmastered:true}).items;
  if(range==='wrong')return filterVocabulary(rows,lookup,{wrong:true}).items;
  throw Error('请选择导出范围');
}

function createPaper(input){
  const {mode='enZh',range='filtered',bookName='词汇练习',phonetic=false,
    answers=false,header=true,date=new Date()}=input;
  if(!Object.hasOwn(paperModes,mode))throw Error('请选择试卷模式');
  const rows=paperRows(input);
  if(!rows?.length)throw Error('当前范围没有词条，请调整筛选条件');
  const title=bookName+' · '+paperModes[mode];
  const info=[paperRanges[range],rows.length+' 词',date.toLocaleDateString('zh-CN')].join(' · ');
  const text=[];
  function section(key){
    const heading=key?'参考答案':title;
    if(header)text.push(heading,info,'');
    else if(key)text.push(heading);
    const entries=rows.map((row,i)=>{
      const n=(i+1)+'.';
      const hint=phonetic&&row.phonetic?' '+row.phonetic:'';
      const prompt=mode==='zhEn'?row.zh:row.en;
      const answer=mode==='zhEn'?row.en:row.zh;
      const full=mode==='study';
      const label=key?answer:prompt;
      const sound=key?'':hint;
      text.push(n+' '+label+sound+(key?'':full?' — '+answer:'  ____________________'));
      return '<div class="entry"><span class="num">'+n+'</span><strong>'+esc(label)+'</strong>'+
        (sound?'<span class="ph">'+esc(sound)+'</span>':'')+
        (key?'':full?'<div class="meaning">'+esc(answer)+'</div>':'<span class="line"></span>')+'</div>';
    });
    return '<section'+(key?' class="key"':'')+'>'+
      (header||key?'<header><h1>'+esc(heading)+'</h1>'+(header?'<small>'+esc(info)+'</small>':'')+'</header>':'')+
      '<div class="grid">'+entries.join('')+'</div></section>';
  }
  let body=section(false);
  if(answers&&mode!=='study'){text.push('');body+=section(true);}
  const html='<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'+
    '<meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; style-src &apos;unsafe-inline&apos;">'+
    '<title>'+esc(title)+'</title><style>'+paperCSS+'</style></head><body><main>'+body+'</main></body></html>';
  return {html,text:text.join('\n'),total:rows.length,title};
}

// Mount a preview inside the caller's dialog. Only this frame is sent to print.
function previewPaper(container,paper,{notify=()=>{}}={}){
  const doc=container.ownerDocument,host=doc.defaultView;
  const frame=doc.createElement('iframe');
  frame.title='A4 默写纸预览';
  frame.style.cssText='display:block;width:100%;height:56vh;border:0;background:white';
  const tools=doc.createElement('div');
  tools.style.cssText='display:flex;gap:8px;flex-wrap:wrap;padding:10px 0';
  function button(label,action){
    const b=doc.createElement('button');
    b.type='button';b.className='button button-secondary';b.textContent=label;
    b.style.cssText='min-height:48px;min-width:48px;flex:1 1 120px';
    b.onclick=action;tools.append(b);return b;
  }
  const print=button('打印 / 另存 PDF',()=>{
    try{
      frame.contentWindow.focus();
      frame.contentWindow.print();
      notify('若未弹出打印窗口，请导出 HTML 后用浏览器打印');
    }catch{notify('当前环境不支持打印，请导出 HTML 或复制文本');}
  });
  print.disabled=true;
  frame.onload=()=>{print.disabled=false;};
  frame.srcdoc=paper.html;
  button('导出 HTML',async()=>{
    const filename='HydroVocab-'+Date.now()+'.html';
    try{
      const file=new host.File([paper.html],filename,{type:'text/html'});
      if(host.navigator.canShare?.({files:[file]})){
        await host.navigator.share({files:[file],title:paper.title});
        return;
      }
      const a=doc.createElement('a');
      const url=host.URL.createObjectURL(file);
      a.href=url;a.download=filename;tools.append(a);a.click();a.remove();
      host.setTimeout(()=>host.URL.revokeObjectURL(url),60000);
      notify('如未出现下载，请使用复制纯文本');
    }catch(e){if(e.name!=='AbortError')notify('当前环境无法导出，请复制纯文本');}
  });
  const fallback=doc.createElement('textarea');
  fallback.hidden=true;fallback.readOnly=true;fallback.rows=6;fallback.style.width='100%';
  fallback.setAttribute('aria-label','试卷纯文本');
  button('复制纯文本',async()=>{
    try{await host.navigator.clipboard.writeText(paper.text);notify('已复制试卷');}
    catch{
      fallback.value=paper.text;fallback.hidden=false;fallback.focus();fallback.select();
      notify('请长按选中的文本并复制');
    }
  });
  container.replaceChildren(tools,fallback,frame);
  return ()=>{frame.remove();tools.remove();fallback.remove();};
}

export { createPaper, paperRows, previewPaper, paperModes, paperRanges };
