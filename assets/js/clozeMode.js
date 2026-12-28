import { compareSpelling } from './spelling.js';
import { esc } from './utils.js';

// Generate literal candidates, never treat dictionary text as a regex.
function clozeForms(item){
  const base=item.en.trim().normalize('NFC');
  const forms=new Set([base,...(Array.isArray(item.forms)?item.forms:[])]);
  if(!item.caseSensitive && item.kind!=='abbr' && /^[A-Za-z]{2,}$/.test(base)){
    const w=base.toLowerCase(),stem=w.slice(0,-1);
    const y=/[^aeiou]y$/.test(w);
    forms.add(y?stem+'ies':w+(/(?:s|x|z|ch|sh)$/.test(w)?'es':'s'));
    forms.add(y?stem+'ied':w.endsWith('e')?w+'d':w+'ed');
    forms.add(w.endsWith('ie')?w.slice(0,-2)+'ying':
      /[^eoy]e$/.test(w)?stem+'ing':w+'ing');
    if(/[^aeiou][aeiou][bdgklmnprtz]$/.test(w)||/^[aeiou][bdgklmnprtz]$/.test(w)){
      forms.add(w+w.slice(-1)+'ed');
      forms.add(w+w.slice(-1)+'ing');
    }
  }
  return [...forms].filter(f=>typeof f==='string'&&f.trim()&&f.length<=260)
    .map(f=>f.trim()).sort((a,b)=>b.length-a.length);
}

function clozeQuestion(item){
  if(!item?.en||item.kind==='reading')return null;
  const sentences=[item.example,item.examples,item.professionalExamples].flat()
    .filter(s=>typeof s==='string'&&s.trim()&&s.length<=4096);
  if(!sentences.length)return null;
  const variants=clozeForms(item).map(s=>s.replace(/[.*+?^$()|[\]\\]/g,'\\$&'));
  if(!variants.length)return null;
  // Consume the left delimiter for older WebViews without lookbehind.
  const boundary='[^\\p{L}\\p{M}\\p{N}_]';
  const pattern=new RegExp('(^|'+boundary+')('+variants.join('|')+')(?=$|'+boundary+')',
    item.caseSensitive?'gu':'giu');
  for(const sentence of sentences){
    const original=sentence.normalize('NFC').trim().replace(/\s+/gu,' ');
    const answers=[];
    const prompt=original.replace(pattern,(_,before,answer)=>{
      answers.push(answer);
      return before+'________';
    });
    if(answers.length)return {item,original,prompt,answers};
  }
  return null;
}

// Each gap expects the form actually used in the sentence. The caller owns scoring.
function checkCloze(question,values){
  const inputs=Array.isArray(values)?values:[values];
  const gaps=question.answers.map((answer,i)=>{
    const typed=String(inputs[i]??'').trim().normalize('NFC');
    const result=compareSpelling(answer,typed.slice(0,512));
    if(typed.length>512)result.right=false;
    if(question.item.caseSensitive && answer!==typed && result.right){
      result.right=false;
      result.letters=Array.from(answer,(text,j)=>({text,wrong:text!==Array.from(typed)[j]}));
    }
    return {...result,answer};
  });
  return {right:inputs.length===gaps.length&&gaps.every(g=>g.right),gaps};
}

function createClozeMode(rows,{notify=()=>{},onFallback=()=>{}}={}){
  const cards=rows.map(clozeQuestion).filter(Boolean);
  if(!cards.length){
    notify('当前词库暂无例句，已自动切换至普通模式');
    onFallback();
    return null;
  }
  let index=0,result=null;
  function current(){return {card:cards[index]??null,index,total:cards.length,result};}
  function submit(values){
    if(!cards[index])return null;
    if(!result)result=checkCloze(cards[index],values);
    return result;
  }
  function next(){
    if(index<cards.length)index++;
    result=null;
    return current();
  }
  return {current,submit,next};
}

// Imported explanations are text. Built-in confusables are local IDs, never HTML.
function renderClozeDetails(item,byId){
  function group(title,values){
    const lines=[...new Set([values].flat().filter(v=>typeof v==='string'&&v.trim()))];
    if(!lines.length)return '';
    return '<details><summary style="min-height:48px;padding:14px 0">'+title+'</summary><ul>'+
      lines.map(v=>'<li>'+esc(v)+'</li>').join('')+'</ul></details>';
  }
  const linked=(item.confusables??[]).map(id=>byId?.get(id)).filter(Boolean)
    .map(row=>row.en+' · '+row.zh);
  return group('熟词僻义',item.rareMeanings)+group('易混辨析',[item.confusableNotes,...linked].flat());
}

export { createClozeMode, clozeQuestion, checkCloze, renderClozeDetails };
