import { clamp, todayKey, localDateKey, dateOffsetKey, weekdayShort } from './utils.js';
import { level } from './scheduler.js';

function metrics(progress) {
  let known=0, rated=0, correct=0, attempts=0, en=0, zh=0;
  for (const r of Object.values(progress.items)) {
    const s=r.selfAssessment, q=r.objective.zhToEn;
    known+=s.known;
    rated+=s.known+s.fuzzy+s.unknown;
    correct+=q.correct;
    attempts+=q.attempts;
    en+=Number(r.mastery.enToZh>=4);
    zh+=Number(r.mastery.zhToEn>=4);
  }
  const percent=(a,b)=>b ? Math.round(a*100/b)+'%' : '暂无数据';
  return { familiarity:percent(known,rated), accuracy:percent(correct,attempts), correct, attempts, en, zh };
}
function statistics(ITEMS,progress,settings,isWeak) {
  const totalItems=ITEMS.length;
  function getStats() {
    let seen = 0;
    let mastered = 0;
    let masterySum = 0;
    let weak = 0;
    for (const item of ITEMS) {
      const record = progress.items[item.id];
      if (record && record.seen > 0) {
        seen += 1;
        masterySum += level(record);
        if (level(record) >= 4) mastered += 1;
        if (isWeak(item)) weak += 1;
      }
    }
    const today = todayKey();
    const todayEvents = progress.history.filter((event) => localDateKey(event.at) === today);
    const todayCount = todayEvents.length;
    const goalPercent = clamp(
      Math.round((todayCount / Math.max(settings.dailyGoal, 1)) * 100),
      0,
      100,
    );
    const masteryPercent = Math.round((masterySum / Math.max(totalItems * 5, 1)) * 100);
    return {
      seen,
      mastered,
      weak,
      newCount: totalItems - seen,
      masteryPercent,
      todayCount,
      goalPercent,
      streak: getStreakDays(),
      ...metrics(progress),
    };
  }

  function getStreakDays() {
    if (!progress.history.length) return 0;
    const days = new Set(progress.history.map((event) => localDateKey(event.at)));
    let cursor = new Date();
    cursor.setHours(12, 0, 0, 0);
    if (!days.has(localDateKey(cursor))) {
      cursor.setDate(cursor.getDate() - 1);
    }
    let streak = 0;
    while (days.has(localDateKey(cursor))) {
      streak += 1;
      cursor.setDate(cursor.getDate() - 1);
    }
    return streak;
  }

  function getActivity() {
    const counts = new Map();
    for (const event of progress.history) {
      const key = localDateKey(event.at);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const days = [];
    for (let offset = -6; offset <= 0; offset += 1) {
      const key = dateOffsetKey(offset);
      const date = new Date();
      date.setHours(12, 0, 0, 0);
      date.setDate(date.getDate() + offset);
      days.push({
        key,
        label: offset === 0 ? '今天' : `周${weekdayShort(date)}`,
        count: counts.get(key) || 0,
        today: offset === 0,
      });
    }
    return days;
  }

  function getMasteryBuckets() {
    const buckets = [
      { label: '未学习', value: 0, tone: 0 },
      { label: '初次接触', value: 0, tone: 1 },
      { label: '有印象', value: 0, tone: 2 },
      { label: '较熟悉', value: 0, tone: 3 },
      { label: '已掌握', value: 0, tone: 4 },
      { label: '很牢固', value: 0, tone: 5 },
    ];
    for (const item of ITEMS) {
      const record = progress.items[item.id];
      if (!record || record.seen === 0) {
        buckets[0].value += 1;
      } else if (level(record) <= 1) {
        buckets[1].value += 1;
      } else if (level(record) === 2) {
        buckets[2].value += 1;
      } else if (level(record) === 3) {
        buckets[3].value += 1;
      } else if (level(record) === 4) {
        buckets[4].value += 1;
      } else {
        buckets[5].value += 1;
      }
    }
    return buckets;
  }


  return { getStats, getStreakDays, getActivity, getMasteryBuckets };
}

export { metrics, statistics };
