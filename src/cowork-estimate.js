'use strict';

// Cowork（云端）用量估算（3.0.2）。
//
// 在云端跑的 Cowork 不在本机留日志，官方用量接口只给「本周各入口占周额度的百分比」
// （seven_day_breakdown）。为了让 Token 活动和额度对得上，这里按下面的办法估一个 token 数：
//   1. 每次读到官方额度时记下 Cowork 占周额度的点数（份额 × 周已用的精确百分比），
//      同一个周期里点数涨了多少，就记到当天头上（周期换了从 0 重新算）；
//   2. 用本机 Claude Code 这一周「每 1 个点对应多少 token、多少美元」折算成 token 和等价费用
//      （本机日志里的 Claude Code 用量 ÷ 官方给 Claude Code 的点数），换算比例随当天的点数一起记下。
// 都是估算：型号不同，每个点对应的 token 不同；第一次看到某个周期时，之前几天的 Cowork 点数会记在这一天。

const COWORK_MODEL_KEY = 'glaudex:cowork-estimate';
const MIN_CALIBRATION_POINTS = 0.5;
const WINDOW_TOLERANCE_MS = 10 * 60 * 1000;
const MAX_DAYS = 800;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

// 某个入口占周额度的点数：优先用份额 × 周已用的精确百分比（两位小数），没有再用接口给的整数。
function surfacePoints(breakdown, weeklyWindow, key) {
  const row = (Array.isArray(breakdown?.rows) ? breakdown.rows : []).find((item) => item?.key === key);
  if (!row) return null;
  const share = finite(row.sharePercent);
  const used = finite(weeklyWindow?.usedPrecise ?? weeklyWindow?.usedPercent);
  if (share !== null && used !== null) return Math.max(0, (share / 100) * used);
  const ofLimit = finite(row.limitPercent);
  return ofLimit === null ? null : Math.max(0, ofLimit);
}

// 本机 Claude Code 这一周的 token 和费用 ÷ 官方给 Claude Code 的点数。点数太少时比例不稳，不更新。
function calibrate({ localTokens, localCostUsd, claudeCodePoints }) {
  const points = finite(claudeCodePoints);
  const tokens = finite(localTokens);
  if (points === null || points < MIN_CALIBRATION_POINTS || !(tokens > 0)) return null;
  const cost = finite(localCostUsd);
  return {
    tokensPerPoint: tokens / points,
    usdPerPoint: cost !== null && cost > 0 ? cost / points : null
  };
}

function emptyStore() {
  return { version: 1, window: null, points: 0, ratio: null, days: {} };
}

function normalizeStore(raw) {
  const store = emptyStore();
  if (!raw || typeof raw !== 'object') return store;
  store.window = finite(raw.window);
  store.points = Math.max(0, finite(raw.points) || 0);
  if (raw.ratio && finite(raw.ratio.tokensPerPoint) > 0) {
    store.ratio = { tokensPerPoint: Number(raw.ratio.tokensPerPoint), usdPerPoint: finite(raw.ratio.usdPerPoint) };
  }
  for (const [day, value] of Object.entries(raw.days || {})) {
    const points = finite(value?.points);
    if (!ISO_DAY.test(day) || !(points > 0)) continue;
    const entry = { points };
    if (finite(value.tokensPerPoint) > 0) entry.tokensPerPoint = Number(value.tokensPerPoint);
    if (finite(value.usdPerPoint) > 0) entry.usdPerPoint = Number(value.usdPerPoint);
    store.days[day] = entry;
  }
  return store;
}

/**
 * 记一次官方读数。返回 { changed: 存档要不要写, daysChanged: 某天的估算变了没有（要重画 Token 活动） }。
 * @param store normalizeStore 的结果（就地修改）
 * @param sample.windowStart 本周周期的开始时间（毫秒）
 * @param sample.points Cowork 占周额度的点数
 * @param sample.day 读数所在的本地日期
 * @param sample.ratio calibrate 的结果（可为 null）
 */
function recordSample(store, { windowStart, points, day, ratio = null }) {
  const value = finite(points);
  if (value === null || !ISO_DAY.test(String(day || ''))) return { changed: false, daysChanged: false };
  let changed = false;
  let daysChanged = false;
  const window = finite(windowStart);
  let base = store.points;
  // 接口每次给的周期开始时间小数秒都不一样（…800998、…800763），相差 10 分钟以内算同一周。
  const sameWindow = window !== null && store.window !== null && Math.abs(window - store.window) < WINDOW_TOLERANCE_MS;
  if (window !== null && !sameWindow) {
    // 新的一周：从 0 算起（第一次看到这个周期时，之前的点数也算在今天）。
    store.window = window;
    base = 0;
    store.points = 0;
    changed = true;
  }
  if (ratio && ratio.tokensPerPoint > 0) {
    store.ratio = { tokensPerPoint: ratio.tokensPerPoint, usdPerPoint: ratio.usdPerPoint ?? null };
    changed = true;
    // 今天还在累计：今天这一项跟着用最新的比例（第一次有比例、或者差了 5% 以上才算要重画）。
    const todayEntry = store.days[day];
    if (todayEntry) {
      const before = todayEntry.tokensPerPoint;
      todayEntry.tokensPerPoint = ratio.tokensPerPoint;
      if (ratio.usdPerPoint) todayEntry.usdPerPoint = ratio.usdPerPoint;
      if (!before || Math.abs(ratio.tokensPerPoint - before) / before > 0.05) daysChanged = true;
    }
  }
  // 份额和百分比都是取整后的数，读数会上下抖；只记比见过的最高值多出来的部分。
  const delta = value - base;
  if (delta > 0.005) {
    const entry = store.days[day] || { points: 0 };
    entry.points = Math.round((entry.points + delta) * 1000) / 1000;
    if (store.ratio) {
      entry.tokensPerPoint = store.ratio.tokensPerPoint;
      if (store.ratio.usdPerPoint) entry.usdPerPoint = store.ratio.usdPerPoint;
    }
    store.days[day] = entry;
    store.points = value;
    changed = true;
    daysChanged = true;
  }
  const days = Object.keys(store.days).sort();
  for (const old of days.slice(0, Math.max(0, days.length - MAX_DAYS))) {
    delete store.days[old];
    changed = true;
  }
  return { changed, daysChanged };
}

// 某一天的估算：点数 × 当天记下的换算比例（当天没有就用最新的）。
function estimateForDay(store, day) {
  const entry = store?.days?.[day];
  if (!entry || !(entry.points > 0)) return null;
  const tokensPerPoint = entry.tokensPerPoint || store.ratio?.tokensPerPoint || null;
  const usdPerPoint = entry.usdPerPoint || store.ratio?.usdPerPoint || null;
  return {
    points: entry.points,
    tokens: tokensPerPoint ? Math.round(entry.points * tokensPerPoint) : 0,
    costUsd: usdPerPoint ? entry.points * usdPerPoint : null
  };
}

// 把估算并进一份日汇总（Token 活动的 days 或存档的 history.days 里的一项）。
function applyToDay(input, estimate) {
  if (!estimate || !(estimate.tokens > 0)) return input;
  // 已经并过一次的（同一份数据再并一次）先把上次的减掉，免得翻倍。
  const previous = input.coworkEstimate;
  const day = previous ? {
    ...input,
    value: Math.max(0, (Number(input.value) || 0) - (Number(previous.value) || 0)),
    tokens: Math.max(0, (Number(input.tokens) || 0) - (Number(previous.tokens) || 0)),
    costUsd: (Number(input.costUsd) || 0) - (Number(previous.costUsd) || 0),
    ...(Number.isFinite(Number(input.costUsdHigh)) ? { costUsdHigh: Number(input.costUsdHigh) - (Number(previous.costUsd) || 0) } : {})
  } : input;
  const ratio = day.tokens > 0 && Number(day.value) > 0 ? Number(day.value) / day.tokens : 1;
  const models = (Array.isArray(day.models) ? day.models : []).filter((model) => model?.model !== COWORK_MODEL_KEY);
  models.push({ model: COWORK_MODEL_KEY, value: estimate.tokens, costUsd: estimate.costUsd, estimated: true });
  models.sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0));
  return {
    ...day,
    value: Math.round((Number(day.value) || 0) + estimate.tokens * ratio),
    tokens: (Number(day.tokens) || 0) + estimate.tokens,
    costUsd: (Number(day.costUsd) || 0) + (estimate.costUsd || 0),
    ...(Number.isFinite(Number(day.costUsdHigh)) ? { costUsdHigh: Number(day.costUsdHigh) + (estimate.costUsd || 0) } : {}),
    models,
    coworkEstimate: {
      tokens: estimate.tokens,
      value: Math.round(estimate.tokens * ratio),
      points: Math.round(estimate.points * 100) / 100,
      costUsd: estimate.costUsd
    }
  };
}

function emptyDay(day) {
  return {
    day,
    value: 0,
    tokens: 0,
    ioTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    costUsd: 0,
    unpricedTokens: 0,
    unpricedModels: [],
    threads: 0,
    models: [],
    projects: [],
    hours: new Array(24).fill(0)
  };
}

// 并进一份日汇总列表：已有的天叠上去，没有本机用量、只有 Cowork 的天补一项。只管 [fromDay, toDay) 里的天。
function mergeIntoDays(days, store, { fromDay = '0000-00-00', toDay = '9999-99-99' } = {}) {
  const list = Array.isArray(days) ? days : [];
  const byDay = new Map(list.map((item) => [item.day, item]));
  for (const day of Object.keys(store?.days || {})) {
    if (day < fromDay || day >= toDay || byDay.has(day)) continue;
    if (!(estimateForDay(store, day)?.tokens > 0)) continue;
    byDay.set(day, emptyDay(day));
  }
  return [...byDay.values()]
    .map((item) => (item.day >= fromDay && item.day < toDay ? applyToDay(item, estimateForDay(store, item.day)) : item))
    .sort((a, b) => a.day.localeCompare(b.day));
}

module.exports = {
  COWORK_MODEL_KEY,
  applyToDay,
  calibrate,
  emptyStore,
  estimateForDay,
  mergeIntoDays,
  normalizeStore,
  recordSample,
  surfacePoints
};
