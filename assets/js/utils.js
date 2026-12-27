const ESCAPE_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ESCAPE_MAP[char]);
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function asInt(value, fallback = 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : fallback;
  }

  function normalizeLabel(value) {
    return String(value || '')
      .toLowerCase()
      .replace(/[\s·,，;；/()（）=＝\-—]/g, '');
  }

  function localDateKey(timestamp = Date.now()) {
    const date = new Date(timestamp);
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
  }

  function todayKey() {
    return localDateKey();
  }

  function dateOffsetKey(offsetDays) {
    const date = new Date();
    date.setHours(12, 0, 0, 0);
    date.setDate(date.getDate() + offsetDays);
    return localDateKey(date);
  }

  function weekdayShort(timestamp) {
    return ['日', '一', '二', '三', '四', '五', '六'][new Date(timestamp).getDay()];
  }

  function shuffle(values) {
    const copy = values.slice();
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function uniqueBy(values, keyFn) {
    const seen = new Set();
    const out = [];
    for (const value of values) {
      const key = keyFn(value);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
    return out;
  }


export { esc, clamp, asInt, normalizeLabel, localDateKey, todayKey, dateOffsetKey, weekdayShort, shuffle, uniqueBy };
