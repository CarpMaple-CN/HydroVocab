// Provider resolves wordKey or legacy ID within the active profile only.
function filterVocabulary(rows,lookup,{tags=[],unmastered=false,wrong=false,due=false,
  mode='all',now=Date.now()}={}){
  const dimensions={'en-zh':'enToZh','zh-en':'zhToEn',spelling:'spelling'};
  if(mode!=='all'&&!Object.hasOwn(dimensions,mode))throw Error('未知学习模式');
  const items=[];
  let mastered=0,review=0;
  for(const item of rows){
    if(!tags.every(tag=>item.tags?.includes(tag)))continue;
    const record=lookup(item.wordKey,item);
    const m=record?.mastery;
    const complete=(mode==='spelling'?m?.spelling:Math.min(m?.enToZh??0,m?.zhToEn??0))>=4;
    if(unmastered&&complete)continue;
    const misses=Object.values(record?.objective??{}).some(c=>c.incorrect>0)||
      record?.legacy?.choiceMisses>0;
    if(wrong&&!misses)continue;
    const keys=mode==='all'?Object.values(dimensions):[dimensions[mode]];
    const ready=keys.some(k=>{
      const at=record?.fsrs?.[k]?.nextReviewAt;
      return Number.isFinite(at)&&at<=now;
    });
    if(due&&!ready)continue;
    items.push(item);
    if(complete)mastered++;
    if(ready)review++;
  }
  return {items,total:items.length,mastered,due:review};
}
export { filterVocabulary };

