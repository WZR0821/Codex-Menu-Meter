// 每日用量汇总落盘（2.0.0）。
// 本机日志不会一直留着（Claude Code 默认只留 30 天），要看一年就得自己存每天的汇总。
// 每天按「模型 × 速度 × 提示长度档」存 token 分量（未缓存输入、5 分钟缓存写、1 小时缓存写、缓存读、输出、请求数），
// 费用不存，每次按当时的价格表重算：改价、价格表自动更新后，旧数据跟着按新价算。
const { componentsCostUsd, promptClassOf, entryPromptTokens } = require('./model-pricing');

const DAILY_STORE_VERSION = 1;
// 存两年多一点；界面目前最多用到近一年和它的前一段。
const DAILY_STORE_MAX_DAYS = 800;
const PROVIDERS = ['codex', 'claude', 'antigravity'];

function num(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function localIsoDate(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function createDayAccumulator() {
  return { t: 0, io: 0, in: 0, ci: 0, w: 0, sessions: new Set(), models: new Map() };
}

// 分档键：s/f（标准 / 快速档）+ 提示长度档下界（千 token），如 s0、s272、f0。
function tierKey(entry) {
  return `${entry?.speed === 'fast' ? 'f' : 's'}${Math.round(promptClassOf(entryPromptTokens(entry)) / 1000)}`;
}

function addEntry(accumulator, entry) {
  accumulator.t += num(entry.tokens);
  accumulator.io += num(entry.ioTokens);
  accumulator.in += num(entry.inputTokens);
  accumulator.ci += num(entry.cachedInputTokens);
  accumulator.w += num(entry.weighted);
  if (entry.sessionId) accumulator.sessions.add(entry.sessionId);
  const model = String(entry.model || '?');
  let tiers = accumulator.models.get(model);
  if (!tiers) {
    tiers = {};
    accumulator.models.set(model, tiers);
  }
  const key = tierKey(entry);
  const parts = tiers[key] || (tiers[key] = [0, 0, 0, 0, 0, 0]);
  parts[0] += num(entry.baseInputTokens);
  parts[1] += num(entry.cacheWrite5mTokens);
  parts[2] += num(entry.cacheWrite1hTokens);
  parts[3] += num(entry.cachedInputTokens);
  parts[4] += num(entry.outputTokens);
  parts[5] += 1;
}

function finishDay(accumulator) {
  return {
    t: accumulator.t,
    io: accumulator.io,
    in: accumulator.in,
    ci: accumulator.ci,
    w: Math.round(accumulator.w),
    s: accumulator.sessions.size,
    m: Object.fromEntries(accumulator.models)
  };
}

// entries → { 'YYYY-MM-DD': 日记录 }，只收 [fromTs, toTs) 之间的条目（不传就不限）。
function buildDayRecords(entries, { fromTs = -Infinity, toTs = Infinity } = {}) {
  const days = new Map();
  for (const entry of entries || []) {
    const ts = Number(entry?.ts);
    if (!Number.isFinite(ts) || ts < fromTs || ts >= toTs) continue;
    const day = localIsoDate(ts);
    let accumulator = days.get(day);
    if (!accumulator) {
      accumulator = createDayAccumulator();
      days.set(day, accumulator);
    }
    addEntry(accumulator, entry);
  }
  return Object.fromEntries([...days].map(([day, accumulator]) => [day, finishDay(accumulator)]));
}

// 增量版：回填时一个文件一个文件地往里加，不必把全部条目留在内存里。
function createDayRecordBuilder() {
  const days = new Map();
  return {
    add(entry) {
      const ts = Number(entry?.ts);
      if (!Number.isFinite(ts)) return;
      const day = localIsoDate(ts);
      let accumulator = days.get(day);
      if (!accumulator) {
        accumulator = createDayAccumulator();
        days.set(day, accumulator);
      }
      addEntry(accumulator, entry);
    },
    finish() {
      return Object.fromEntries([...days].map(([day, accumulator]) => [day, finishDay(accumulator)]));
    }
  };
}

function emptyProviderStore() {
  return { backfilled: false, coverageStart: null, days: {} };
}

function normalizeStore(raw) {
  const store = { version: DAILY_STORE_VERSION, providers: {} };
  const sameVersion = raw?.version === DAILY_STORE_VERSION;
  for (const provider of PROVIDERS) {
    const source = raw?.providers?.[provider];
    const next = emptyProviderStore();
    if (source && typeof source === 'object') {
      for (const [day, record] of Object.entries(source.days || {})) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(day) && record && typeof record === 'object' && Number.isFinite(Number(record.t))) {
          next.days[day] = record;
        }
      }
      // 版本变了（汇总口径改过）：已存的天先留着，回填重跑一遍，能从日志重算的天以新算的为准。
      next.backfilled = sameVersion && source.backfilled === true;
      next.rebuild = !sameVersion;
      next.coverageStart = typeof source.coverageStart === 'string' ? source.coverageStart : null;
    }
    store.providers[provider] = next;
  }
  return store;
}

function earliestDay(days) {
  let earliest = null;
  for (const day of Object.keys(days)) {
    if (!earliest || day < earliest) earliest = day;
  }
  return earliest;
}

// 各平台的加权系数（未缓存输入、5 分钟缓存写、1 小时缓存写、缓存读、输出），和各自解析器里 entry.weighted 的算法一致：
// Codex 见 codex-token-activity.js，Claude 见 claude-token-activity.js，Antigravity 见 antigravity.js。
const WEIGHT_COEFFICIENTS = Object.freeze({
  codex: [1, 1, 1, 0.1, 6],
  claude: [1, 1.25, 1.25, 0.1, 5],
  antigravity: [1, 1, 1, 0.1, 6]
});

function tierPartsWeight(parts, coefficients) {
  let weight = 0;
  for (let index = 0; index < 5; index += 1) weight += num(parts[index]) * coefficients[index];
  return weight;
}

function tierPartsTokens(parts) {
  if (!Array.isArray(parts)) return 0;
  return num(parts[0]) + num(parts[1]) + num(parts[2]) + num(parts[3]) + num(parts[4]);
}

function modelRecordTokens(tiers) {
  let total = 0;
  for (const parts of Object.values(tiers || {})) total += tierPartsTokens(parts);
  return total;
}

// 按模型 × 分档保底合并单日记录：会话被删除后，已存档的旧模型（如 Antigravity 的 Opus 5 / GPT）
// 不会被同一天新产生的其他模型用量整天覆写抹掉。
function mergeModelDayRecord(stored, incoming, provider = null) {
  const storedModels = stored?.m && typeof stored.m === 'object' ? stored.m : null;
  const incomingModels = incoming?.m && typeof incoming.m === 'object' ? incoming.m : null;
  if (!storedModels || !incomingModels) return null;

  const mergedModels = {};
  const modelNames = new Set([...Object.keys(storedModels), ...Object.keys(incomingModels)]);
  let preservedMissingModels = 0;
  let total = 0;
  let io = 0;
  let input = 0;
  let cachedInput = 0;
  let weighted = 0;
  const coefficients = WEIGHT_COEFFICIENTS[provider] || null;

  for (const model of modelNames) {
    const prevTiers = storedModels[model] || null;
    const nextTiers = incomingModels[model] || null;
    if (prevTiers && !nextTiers) preservedMissingModels += 1;
    const tierKeys = new Set([...Object.keys(prevTiers || {}), ...Object.keys(nextTiers || {})]);
    const mergedTiers = {};
    for (const key of tierKeys) {
      const prevParts = Array.isArray(prevTiers?.[key]) ? prevTiers[key].map(num) : null;
      const nextParts = Array.isArray(nextTiers?.[key]) ? nextTiers[key].map(num) : null;
      const chosen = !prevParts
        ? nextParts
        : !nextParts
          ? prevParts
          : tierPartsTokens(nextParts) >= tierPartsTokens(prevParts)
            ? nextParts
            : prevParts;
      if (!chosen) continue;
      mergedTiers[key] = chosen;
      const [base, write5m, write1h, read, output] = chosen;
      total += base + write5m + write1h + read + output;
      io += base + write5m + write1h + output;
      input += base + write5m + write1h + read;
      cachedInput += read;
      if (coefficients) weighted += tierPartsWeight(chosen, coefficients);
    }
    if (Object.keys(mergedTiers).length) mergedModels[model] = mergedTiers;
  }

  // 如果所有模型完全来自新记录且未额外保留旧模型，沿用 incoming 自身精确加权值与会话数。
  const sameAsIncoming = preservedMissingModels === 0
    && JSON.stringify(mergedModels) === JSON.stringify(incomingModels);
  if (sameAsIncoming) {
    return {
      ...incoming,
      s: Math.max(num(stored.s), num(incoming.s))
    };
  }
  const sameAsStored = JSON.stringify(mergedModels) === JSON.stringify(storedModels);
  if (sameAsStored) return stored;

  return {
    t: total,
    io,
    in: input,
    ci: cachedInput,
    // 知道平台时按它的系数从合并后的分量重算；不知道时（旧调用）只能取两边较大的那个。
    w: coefficients ? Math.round(weighted) : Math.max(num(stored.w), num(incoming.w)),
    s: Math.max(num(stored.s), num(incoming.s) + (preservedMissingModels > 0 ? 1 : 0)),
    m: mergedModels
  };
}

// 把新算出的日记录并进存储。日志或会话会被清理（Claude Code 默认 30 天、Antigravity 删除会话），
// 所以按模型 × 分档保底合并，不会把已存档的模型覆盖抹掉；replace=true（口径升级后的重建）时以新算的为准。
function mergeDayRecords(providerStore, records, { replace = false, provider = null } = {}) {
  let changed = false;
  for (const [day, record] of Object.entries(records || {})) {
    const stored = providerStore.days[day];
    if (stored && !replace) {
      const merged = mergeModelDayRecord(stored, record, provider);
      if (merged) {
        if (merged === stored || JSON.stringify(stored) === JSON.stringify(merged)) continue;
        providerStore.days[day] = merged;
        changed = true;
        continue;
      }
      if (num(record.t) < num(stored.t)) continue;
    }
    if (stored && JSON.stringify(stored) === JSON.stringify(record)) continue;
    providerStore.days[day] = record;
    changed = true;
  }
  const earliest = earliestDay(providerStore.days);
  if (earliest && (!providerStore.coverageStart || earliest < providerStore.coverageStart)) {
    providerStore.coverageStart = earliest;
    changed = true;
  }
  return changed;
}

function pruneStore(store, now = Date.now()) {
  const cutoff = new Date(now);
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - DAILY_STORE_MAX_DAYS);
  const cutoffDay = localIsoDate(cutoff.getTime());
  for (const provider of PROVIDERS) {
    const days = store.providers[provider]?.days || {};
    for (const day of Object.keys(days)) {
      if (day < cutoffDay) delete days[day];
    }
  }
  return store;
}

function serializeStore(store) {
  const providers = {};
  for (const provider of PROVIDERS) {
    const source = store.providers[provider] || emptyProviderStore();
    providers[provider] = {
      backfilled: source.backfilled === true,
      coverageStart: source.coverageStart || null,
      days: source.days
    };
  }
  return JSON.stringify({ version: DAILY_STORE_VERSION, savedAt: Date.now(), providers });
}

function roundCents(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

// 日记录 → 界面用的单日汇总（字段和按日志现算的那 30 天一致，只是没有项目拆分）。费用按当前价格表算。
function summarizeDayRecord(day, record) {
  let costUsd = 0;
  let unpricedTokens = 0;
  const unpricedModels = new Set();
  const models = [];
  for (const [model, tiers] of Object.entries(record.m || {})) {
    let tokens = 0;
    let cost = 0;
    let priced = model !== '?';
    for (const [key, parts] of Object.entries(tiers || {})) {
      if (!Array.isArray(parts)) continue;
      const [base, write5m, write1h, read, output] = parts.map(num);
      tokens += base + write5m + write1h + read + output;
      if (!priced) continue;
      const promptClass = Number(key.slice(1)) * 1000;
      const value = componentsCostUsd(model, { base, write5m, write1h, read, output }, {
        fast: key[0] === 'f',
        promptTokens: promptClass + 1
      });
      if (value === null) priced = false;
      else cost += value;
    }
    if (priced) costUsd += cost;
    else {
      unpricedTokens += tokens;
      unpricedModels.add(model);
    }
    if (model !== '?') models.push({ model, value: tokens, costUsd: priced ? roundCents(cost) : null });
  }
  models.sort((a, b) => b.value - a.value);
  return {
    day,
    value: num(record.w),
    tokens: num(record.t),
    ioTokens: num(record.io),
    inputTokens: num(record.in),
    cachedInputTokens: num(record.ci),
    costUsd: roundCents(costUsd),
    unpricedTokens,
    unpricedModels: [...unpricedModels],
    threads: num(record.s),
    models,
    projects: [],
    archived: true
  };
}

module.exports = {
  WEIGHT_COEFFICIENTS,
  DAILY_STORE_VERSION,
  DAILY_STORE_MAX_DAYS,
  buildDayRecords,
  createDayRecordBuilder,
  mergeDayRecords,
  normalizeStore,
  pruneStore,
  serializeStore,
  summarizeDayRecord,
  localIsoDate
};
