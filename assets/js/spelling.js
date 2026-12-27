import { attempt } from './quiz.js';
import { objectiveStats } from './scheduler.js';

const normalize = text => text.trim().toLowerCase();

// Align letters so one missing character does not mark the whole suffix wrong.
function compareSpelling(expected, answer) {
  const target = Array.from(normalize(expected));
  const typed = Array.from(normalize(answer));
  const rows = Array.from({length:target.length+1}, () => new Uint32Array(typed.length+1));
  for (let i=0; i<=target.length; i++) rows[i][0]=i;
  for (let j=0; j<=typed.length; j++) rows[0][j]=j;
  for (let i=1; i<=target.length; i++) {
    for (let j=1; j<=typed.length; j++) {
      rows[i][j] = Math.min(rows[i-1][j]+1, rows[i][j-1]+1,
        rows[i-1][j-1]+Number(target[i-1]!==typed[j-1]));
    }
  }
  const letters=[];
  let i=target.length, j=typed.length;
  while (i || j) {
    if (i && j && target[i-1]===typed[j-1]) {
      letters.push({text:typed[--j],wrong:false});
      i--;
    } else if (i && rows[i][j]===rows[i-1][j]+1) {
      letters.push({text:'＿',wrong:true});
      i--;
    } else {
      if (!j || rows[i][j]!==rows[i][j-1]+1) i--;
      const ch=typed[--j];
      letters.push({text:ch===' ' ? '␣' : ch,wrong:true});
    }
  }
  return {right:rows[target.length][typed.length]===0,letters:letters.reverse()};
}

function spellingSummary(progress) {
  const {accuracy,correct,attempts}=objectiveStats(progress,'spelling');
  const ratio=accuracy===null ? '暂无数据' : Math.round(accuracy*100)+'%';
  return '拼写首次正确率 '+ratio+'（'+correct+'/'+attempts+'）';
}

// One event per card. Retry edits that event, never the original verdict.
function createSpelling(items, getScheduler, record) {
  const used=new Set();
  let item=null, event=null, result=null, answer='';
  function current() {
    if (!item) item=getScheduler().drawItem(used);
    return {item,answer,result,index:used.size+1,total:items.length};
  }
  function clearCard() {
    item=null;
    event=null;
    result=null;
    answer='';
  }
  function submit(value) {
    if (!item || result || !normalize(value)) return false;
    answer=value;
    result=compareSpelling(item.en,answer);
    if (!event) event=attempt(item.id,'spelling',result.right);
    else event.retryCount++;
    record(event);
    return true;
  }
  function next() {
    if (!result) return;
    used.add(item.id);
    if (used.size>=items.length) used.clear();
    clearCard();
  }
  function retryWord() {
    if (result && !result.right) {
      result=null;
      answer='';
    }
  }
  return {current,submit,next,retryWord,
    draft(value) { if (!result) answer=value; },
    reset() { used.clear(); clearCard(); }};
}

export { createSpelling, spellingSummary, compareSpelling };
