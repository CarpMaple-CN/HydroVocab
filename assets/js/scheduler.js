import { clamp } from './utils.js';

const direction = mode => mode === 'spelling' ? 'spelling' : mode === 'en-zh' ? 'enToZh' : 'zhToEn';
const level = r => Math.min(r.mastery.enToZh, r.mastery.zhToEn);

const DAY = 86400000;
const MAX_TIME = 8640000000000000;

// The V2 fsrs slot holds a tagged schedule. This is modified SM-2, not FSRS.
// Ease uses integer hundredths so every device replays the same event log.
function scheduleReview(record, key, event) {
  const missed = event.firstAttemptCorrect === false;
  const spelling = key === 'spelling';
  // A correct choice awaiting self-assessment has no final grade yet.
  if (!missed && !spelling && !event.rating) return;
  const plans = record.fsrs ??= {
    algorithm:'sm2-v1', enToZh:null, zhToEn:null, spelling:null
  };
  const prior = plans[key];
  const lastReviewAt = Math.max(prior?.lastReviewAt ?? 0, event.at);
  const quality = missed || event.rating === 'unknown' ? 1 :
    event.rating === 'fuzzy' ? 2 : spelling ? 5 : 4;
  const success = quality >= 3;
  const repetitions = success ? (prior?.repetitions ?? 0) + 1 : 0;
  const ease = prior?.ease ?? 250;
  const gap = 5 - quality;
  const nextEase = clamp(ease + 10 - gap * (8 + gap * 2), 130, 300);
  // Relearn errors in 10 minutes, hesitant answers in 30 minutes.
  const intervalMs = !success ? (quality === 1 ? 10 : 30) * 60000 :
    repetitions === 1 ? DAY : repetitions === 2 ? 6 * DAY :
    Math.min(365, Math.round(prior.intervalMs / DAY * ease / 100)) * DAY;
  plans[key] = {lastReviewAt, nextReviewAt:Math.min(MAX_TIME,lastReviewAt + intervalMs),
    intervalMs, ease:nextEase, repetitions};
}

function objectiveStats(progress, mode) {
  if (mode !== 'zh-en' && mode !== 'spelling') throw new Error('该模式没有客观答题记录');
  let attempts = 0, correct = 0;
  for (const item of Object.values(progress.items)) {
    const counts = item.objective[direction(mode)];
    attempts += counts.attempts;
    correct += counts.correct;
  }
  return {attempts, correct, incorrect:attempts-correct, accuracy:attempts ? correct/attempts : null};
}

// Apply one attempt once. A correction never earns a mastery point.
function applyEvent(r, e) {
  const key = direction(e.mode);
  const wrong = e.firstAttemptCorrect === false;
  if (e.firstAttemptCorrect !== null) {
    const counts = r.objective[key];
    counts.attempts++;
    counts[wrong ? 'incorrect' : 'correct']++;
  }
  if (e.rating) r.selfAssessment[e.rating]++;
  if (wrong || e.rating || key === 'spelling') {
    const delta = !wrong && (key === 'spelling' || e.rating === 'known') ? 1 : -1;
    r.streak[key] = delta > 0 ? r.streak[key] + 1 : 0;
    r.mastery[key] = e.rating === 'unknown' && !wrong ? 0 : clamp(r.mastery[key]+delta,0,5);
  }
  scheduleReview(r, key, e);
  r.seen++;
  r.lastSeen = e.at;
  r.lastRating = e.rating;
}

function scheduler(ITEMS, progress, settings, mode, {examMode = false, clock = Date.now} = {}) {
  const key = direction(mode);
  const candidates = mode === 'spelling' ? ITEMS.filter(i => i.kind !== 'reading') : ITEMS;
  function nextReviewAt(item) {
    return progress.items[item.id]?.fsrs?.[key]?.nextReviewAt ?? null;
  }
  function dueItems(pool = candidates, now = clock()) {
    return pool.filter(item => {
      const due = nextReviewAt(item);
      return due !== null && due <= now;
    }).sort((a,b) => nextReviewAt(a) - nextReviewAt(b));
  }
  function statusOf(item) {
    const record = progress.items[item.id];
    if (!record || record.seen === 0) return { id: 'new', label: '未学习' };
    if (level(record) >= 4) return { id: 'mastered', label: '已掌握' };
    return { id: 'learning', label: '巩固中' };
  }

  function isWeak(item) {
    const record = progress.items[item.id];
    if (!record || record.seen === 0) return false;
    if (mode === 'spelling') return record.objective.spelling.incorrect > 0 && record.mastery.spelling < 4;
    if ((record.objective.zhToEn.incorrect + (record.legacy?.choiceMisses || 0)) > 0 && level(record) < 4) return true;
    return (
      record.lastRating === 'unknown' ||
      record.lastRating === 'fuzzy' ||
      (record.selfAssessment.unknown > 0 && level(record) < 4)
    );
  }

  function weakScore(item) {
    const record = progress.items[item.id];
    if (!record || record.seen === 0) return 0;
    if (mode === 'spelling') return record.objective.spelling.incorrect * 3.2 - record.mastery.spelling * 0.65;
    let score = 0;
    score += record.selfAssessment.unknown * 4;
    score += record.selfAssessment.fuzzy * 1.7;
    score += ((record.objective.zhToEn.incorrect + (record.legacy?.choiceMisses || 0)) || 0) * 3.2;
    if (record.lastRating === 'unknown') score += 4;
    if (record.lastRating === 'fuzzy') score += 1.5;
    score -= level(record) * 0.65;
    return score;
  }

  function getWeakItems(limit) {
    return candidates.filter(isWeak)
      .sort((a, b) => weakScore(b) - weakScore(a))
      .slice(0, limit == null ? ITEMS.length : limit);
  }
  function selectionWeight(item) {
    const record = progress.items[item.id];
    if (!record || record.seen === 0) return 3.4;
    if (mode === 'spelling') {
      return 1 + (5-record.mastery.spelling)*0.55 + Math.min(record.objective.spelling.incorrect,6);
    }
    let weight = 1 + (5 - record.mastery[direction(mode)]) * 0.55;
    if (record.lastRating === 'unknown') weight += 4.2;
    else if (record.lastRating === 'fuzzy') weight += 2.2;
    else if (record.lastRating === 'known' && record.streak[direction(mode)] >= 2) weight -= 0.45;
    weight += Math.min(record.selfAssessment.unknown, 8) * 0.75;
    weight += Math.min(record.selfAssessment.fuzzy, 8) * 0.3;
    weight += Math.min((record.objective.zhToEn.incorrect + (record.legacy?.choiceMisses || 0)) || 0, 6) * 1.1;
    const hours = (clock() - (record.fsrs?.[key]?.lastReviewAt ?? record.lastSeen)) / 3600000;
    if (hours > 6) weight += Math.min((hours - 6) / 24, 1.4);
    if (record.streak[direction(mode)] >= 3) weight *= 0.65;
    return Math.max(0.3, weight);
  }

  function weightedPick(items) {
    if (!items.length) return null;
    const total = items.reduce((sum, item) => sum + selectionWeight(item), 0);
    let threshold = Math.random() * total;
    for (const item of items) {
      threshold -= selectionWeight(item);
      if (threshold <= 0) return item;
    }
    return items[items.length - 1];
  }

  function drawItem(excludeIds) {
    const excluded = excludeIds || new Set();
    let pool = candidates.filter((item) => !excluded.has(item.id));
    if (!pool.length) pool = candidates.slice();
    // Keep manual practice available after all due and unseen cards are exhausted.
    if (!examMode) {
      const due = dueItems(pool);
      const unseen = pool.filter(item => nextReviewAt(item) === null);
      if (due.length) pool = due;
      else if (unseen.length) pool = unseen;
    }
    const weakPool = pool.filter(isWeak);
    if (settings.wrongBoost && weakPool.length > 0 && Math.random() < 0.65) {
      return weightedPick(weakPool);
    }
    return weightedPick(pool);
  }


  return { statusOf, isWeak, getWeakItems, drawItem, nextReviewAt, dueItems };
}

export { direction, level, applyEvent, scheduler, objectiveStats };
