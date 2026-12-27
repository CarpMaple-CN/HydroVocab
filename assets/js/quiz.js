import { uniqueBy, shuffle, normalizeLabel } from './utils.js';

function choices(ITEMS,ITEMS_BY_ID,item) {
  function buildOptions(item) {
    const isReading = item.kind === 'reading';
    const correctText = isReading ? item.zh : item.en;
    const correctLabel = normalizeLabel(correctText);
    const correctZh = normalizeLabel(item.zh);
    const selected = [];
    const usedLabels = new Set([correctLabel]);

    const confusableItems = (item.confusables || [])
      .map((id) => ITEMS_BY_ID.get(id))
      .filter(Boolean);

    const ordered = uniqueBy(
      [
        ...shuffle(confusableItems.slice(0, 5)),
        ...shuffle(
          ITEMS.filter(
            (other) =>
              other.id !== item.id &&
              other.group === item.group &&
              (other.kind === 'reading') === isReading,
          ),
        ),
        ...shuffle(ITEMS.filter((other) => (other.kind === 'reading') === isReading)),
      ],
      (other) => other.id,
    );

    function addCandidate(candidate) {
      if (selected.length >= 3) return;
      if (!candidate || candidate.id === item.id) return;
      if ((candidate.kind === 'reading') !== isReading) return;
      const label = isReading ? candidate.zh : candidate.en;
      const normalized = normalizeLabel(label);
      if (!normalized || usedLabels.has(normalized)) return;
      if (normalizeLabel(candidate.zh) === correctZh) return;
      const correctEnLabel = normalizeLabel(item.en);
      const candidateEnLabel = normalizeLabel(candidate.en);
      if (
        !isReading &&
        (correctEnLabel.includes(candidateEnLabel) ||
          candidateEnLabel.includes(correctEnLabel))
      ) {
        return;
      }
      usedLabels.add(normalized);
      selected.push({
        id: candidate.id,
        text: label,
        correct: false,
      });
    }

    for (const candidate of ordered) addCandidate(candidate);

    const options = [{ id: item.id, text: correctText, correct: true }, ...selected];
    const shuffled = shuffle(options);
    return {
      options: shuffled,
      answerIndex: shuffled.findIndex((option) => option.correct),
    };
  }

  return buildOptions(item);
}

function attempt(id,mode,firstAttemptCorrect=null,rating=null) {
  const eventId=Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  return {eventId,id,mode,firstAttemptCorrect,rating,retryCount:0,at:Date.now()};
}
function select(c,index) {
  if (c.selected!==null || !Number.isInteger(index) || !c.options[index]) return false;
  c.selected=index;
  c.revealed=true;
  if (!c.event) c.event=attempt(c.itemId,'zh-en',c.options[index].correct);
  else c.event.retryCount++;
  return true;
}
function needsRetry(c) {
  return c?.event?.firstAttemptCorrect===false && !c.options[c.selected]?.correct;
}
function retry(c) {
  if (!needsRetry(c) || !c.revealed) return;
  c.options=shuffle(c.options);
  c.answerIndex=c.options.findIndex(o=>o.correct);
  c.selected=null;
  c.revealed=false;
}
function canRate(c,mode,rating) {
  if (!c?.revealed || !['known','fuzzy','unknown'].includes(rating)) return false;
  if (mode==='en-zh') return true;
  return !!c.event && !needsRetry(c) && (c.event.firstAttemptCorrect || rating!=='known');
}

export { choices, attempt, select, needsRetry, retry, canRate };
