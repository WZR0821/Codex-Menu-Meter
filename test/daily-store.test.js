const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildDayRecords,
  ingestEntries,
  mergeStores,
  normalizeStore,
  parseTierKey,
  pruneStore,
  serializeStore,
  summarizeDayRecord,
  DAILY_STORE_VERSION
} = require('../src/daily-store.js');
const { entryCostUsd, setDynamicPrices, normalizeLiteLlmTable, promptBucketOf } = require('../src/model-pricing.js');
const CARDS = require('../src/mobile/cards.js');

const at = (day, hour = 12) => new Date(`${day}T${String(hour).padStart(2, '0')}:00:00`).getTime();

function entry(day, overrides = {}) {
  const base = overrides.baseInputTokens ?? 1_000;
  const read = overrides.cachedInputTokens ?? 9_000;
  const output = overrides.outputTokens ?? 500;
  const write1h = overrides.cacheWrite1hTokens ?? 0;
  return {
    ts: at(day, overrides.hour),
    model: 'claude-opus-5-5',
    sessionId: 's1',
    source: 'claude:/logs/s1',
    speed: 'standard',
    baseInputTokens: base,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: write1h,
    cachedInputTokens: read,
    outputTokens: output,
    inputTokens: base + read + write1h,
    tokens: base + read + write1h + output,
    ioTokens: base + write1h + output,
    weighted: base + output * 5 + read * 0.1,
    ...overrides
  };
}

// 只有未缓存输入的一条：方便核对「100 token」这种数。
function plain(day, tokens, overrides = {}) {
  return entry(day, { baseInputTokens: tokens, cachedInputTokens: 0, outputTokens: 0, ...overrides });
}

test('day records keep per-model, per-tier components and reprice to the per-entry cost', () => {
  const entries = [
    entry('2026-10-01'),
    entry('2026-10-01', { speed: 'fast', sessionId: 's2', source: 'claude:/logs/s2' }),
    entry('2026-10-01', { model: 'claude-haiku-5-5', baseInputTokens: 150_000, cachedInputTokens: 0 }),
    entry('2026-10-01', { model: 'mystery-model' }),
    entry('2026-10-02', { cacheWrite1hTokens: 4_000 })
  ];
  const records = buildDayRecords(entries, { provider: 'claude' });
  assert.deepEqual(Object.keys(records).sort(), ['2026-10-01', '2026-10-02']);
  const first = records['2026-10-01'];
  assert.equal(first.s, 2);
  assert.deepEqual(Object.keys(first.m['claude-opus-5-5']).sort(), ['f0~100000', 's0~100000']);
  assert.deepEqual(Object.keys(first.m['claude-haiku-5-5']), ['s128000~200000']);

  const summary = summarizeDayRecord('2026-10-01', first);
  const expected = entries.slice(0, 3).reduce((sum, item) => sum + entryCostUsd(item), 0);
  assert.ok(Math.abs(summary.costUsd - expected) < 1e-12, `${summary.costUsd} vs ${expected}`);
  assert.equal(summary.costEstimated, undefined);
  assert.equal(summary.tokens, entries.slice(0, 4).reduce((sum, item) => sum + item.tokens, 0));
  assert.equal(summary.unpricedTokens, entries[3].tokens);
  assert.deepEqual(summary.unpricedModels, ['mystery-model']);
  assert.equal(summary.archived, true);
  assert.deepEqual(summary.projects, []);

  // 改价后按新价重算：同一份记录、不同的价格表，费用跟着变。
  const before = summarizeDayRecord('2026-10-02', records['2026-10-02']).costUsd;
  setDynamicPrices({
    ...normalizeLiteLlmTable({
      'claude-opus-5-5': {
        litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 8e-6, output_cost_per_token: 4e-5,
        cache_creation_input_token_cost: 1e-5, cache_creation_input_token_cost_above_1hr: 1.6e-5, cache_read_input_token_cost: 4e-7
      }
    }),
    fetchedAt: Date.now()
  });
  try {
    const after = summarizeDayRecord('2026-10-02', records['2026-10-02']).costUsd;
    assert.ok(Math.abs(after - before * 2) < 1e-9, `${after} vs ${before}`);
  } finally {
    setDynamicPrices(null);
  }
});

test('legacy tier keys still parse with their old upper bounds', () => {
  assert.deepEqual(parseTierKey('s0'), { fast: false, lo: 0, hi: 100_000 });
  assert.deepEqual(parseTierKey('f272'), { fast: true, lo: 272_000, hi: Infinity });
  assert.deepEqual(parseTierKey('s64000~100000'), { fast: false, lo: 64_000, hi: 100_000 });
  assert.deepEqual(parseTierKey('s272000~'), { fast: false, lo: 272_000, hi: Infinity });
  assert.equal(parseTierKey('s64'), null);
  assert.equal(parseTierKey('__proto__'), null);
});

// 修复手册第 05 项。
test('a deleted session keeps its usage and a new session adds on top (A 100 + B 60 = 160)', () => {
  const store = normalizeStore(null).providers.claude;
  ingestEntries(store, [plain('2026-11-10', 100, { sessionId: 'A', source: 'claude:/logs/A' })], { provider: 'claude' });
  // A 的日志被删了，这一轮只看得到 B。
  ingestEntries(store, [plain('2026-11-10', 60, { sessionId: 'B', source: 'claude:/logs/B', hour: 15 })], { provider: 'claude' });
  const day = store.days['2026-11-10'];
  assert.equal(day.t, 160);
  assert.equal(day.s, 2);
  // 连续刷新：数字不变、不算变化。
  for (let i = 0; i < 3; i += 1) {
    assert.equal(ingestEntries(store, [plain('2026-11-10', 60, { sessionId: 'B', source: 'claude:/logs/B', hour: 15 })], { provider: 'claude' }), false);
  }
  assert.equal(store.days['2026-11-10'].t, 160);
  assert.equal(summarizeDayRecord('2026-11-10', store.days['2026-11-10']).threads, 2);
});

test('the same source grows by appends, never doubles, and a partial batch never shrinks it', () => {
  const store = normalizeStore(null).providers.codex;
  const first = [plain('2026-11-11', 100, { hour: 9, source: 'codex:rollout-1', sessionId: 'r1' })];
  ingestEntries(store, first, { provider: 'codex' });
  const appended = [...first, plain('2026-11-11', 50, { hour: 10, source: 'codex:rollout-1', sessionId: 'r1' })];
  assert.equal(ingestEntries(store, appended, { provider: 'codex' }), true);
  assert.equal(store.days['2026-11-11'].t, 150);
  // 统计窗口起点那天只看到后半天：不会把已存的压小。
  assert.equal(ingestEntries(store, appended, { provider: 'codex', fromTs: at('2026-11-11', 10) }), false);
  assert.equal(store.days['2026-11-11'].t, 150);
  // 搬进 archived_sessions、压成 .zst：来源键还是同一个，只算一次。
  assert.equal(ingestEntries(store, appended.map((item) => ({ ...item })), { provider: 'codex' }), false);
  assert.equal(store.days['2026-11-11'].t, 150);
  assert.equal(store.days['2026-11-11'].s, 1);
});

test('one session across models and several models on one day all add up', () => {
  const store = normalizeStore(null).providers.antigravity;
  ingestEntries(store, [
    plain('2026-11-29', 300, { model: 'claude-opus-5-5-high', sessionId: 'c1', source: 'c1' }),
    plain('2026-11-29', 800, { model: 'gemini-4-neon', sessionId: 'c1', source: 'c1', hour: 13 }),
    plain('2026-11-29', 200, { model: 'gemini-4-neon', sessionId: 'c2', source: 'c2', hour: 14 })
  ], { provider: 'antigravity' });
  const day = store.days['2026-11-29'];
  assert.equal(day.t, 1_300);
  assert.equal(day.s, 2);
  const summary = summarizeDayRecord('2026-11-29', day);
  assert.deepEqual(summary.models.map((item) => [item.model, item.value]), [['gemini-4-neon', 1_000], ['claude-opus-5-5-high', 300]]);
  // c1 的会话被删掉后，只剩 c2 的那轮扫描：c1 的两个型号都还在。
  ingestEntries(store, [plain('2026-11-29', 200, { model: 'gemini-4-neon', sessionId: 'c2', source: 'c2', hour: 14 })], { provider: 'antigravity' });
  assert.equal(store.days['2026-11-29'].t, 1_300);
});

test('the weighted value is recomputed from components with each provider\'s coefficients', () => {
  const store = normalizeStore(null).providers.codex;
  const codexEntry = (model, base, read, output, source) => entry('2026-11-20', {
    model, baseInputTokens: base, cachedInputTokens: read, outputTokens: output, source, sessionId: source,
    weighted: base + read * 0.1 + output * 6
  });
  ingestEntries(store, [codexEntry('gpt-6.2-sol', 1_000, 10_000, 1_000, 'a')], { provider: 'codex' });
  ingestEntries(store, [codexEntry('gpt-6.2-astra', 2_000, 20_000, 2_000, 'b')], { provider: 'codex' });
  const day = store.days['2026-11-20'];
  assert.equal(day.w, (1_000 + 1_000 + 6_000) + (2_000 + 2_000 + 12_000));
  assert.equal(day.t, 12_000 + 24_000);
});

test('a version 1 day becomes a baseline: no double counting, estimated until logs cover it', () => {
  const v1 = {
    version: 1,
    savedAt: at('2026-11-01'),
    providers: {
      claude: {
        backfilled: true,
        coverageStart: '2026-10-01',
        days: {
          '2026-10-01': { t: 160, io: 160, in: 160, ci: 0, w: 160, s: 2, m: { 'claude-opus-5-5': { s0: [160, 0, 0, 0, 0, 2] } } }
        }
      }
    }
  };
  const store = normalizeStore(v1);
  const claude = store.providers.claude;
  assert.equal(claude.backfilled, false);
  assert.equal(claude.days['2026-10-01'].t, 160);
  assert.equal(claude.days['2026-10-01'].estimated, false);
  // 日志里只剩 B 的 60：基线盖住，合计不变（不会加成 220），但这一天标「估算」。
  ingestEntries(claude, [plain('2026-10-01', 60, { sessionId: 'B', source: 'B' })], { provider: 'claude' });
  assert.equal(claude.days['2026-10-01'].t, 160);
  assert.equal(claude.days['2026-10-01'].estimated, true);
  assert.equal(summarizeDayRecord('2026-10-01', claude.days['2026-10-01']).estimated, true);
  // A 的日志也还在：两边加起来盖过了基线，基线丢掉，变回精确。
  ingestEntries(claude, [plain('2026-10-01', 100, { sessionId: 'A', source: 'A', hour: 9 })], { provider: 'claude' });
  assert.equal(claude.days['2026-10-01'].t, 160);
  assert.equal(claude.days['2026-10-01'].estimated, false);
  assert.equal(claude.days['2026-10-01'].lb, undefined);
  const round = normalizeStore(JSON.parse(serializeStore(store)));
  assert.equal(round.version, DAILY_STORE_VERSION);
  assert.equal(round.providers.claude.days['2026-10-01'].t, 160);
});

test('store round-trips, prunes old days and drops malformed records', () => {
  const store = normalizeStore(null);
  ingestEntries(store.providers.claude, [entry('2024-01-01'), entry('2026-11-01')], { provider: 'claude' });
  store.providers.claude.backfilled = true;
  store.providers.claude.scanned.k = { g: '10:20', c: '2026-11-01' };
  const restored = normalizeStore(JSON.parse(serializeStore(store)));
  assert.equal(restored.providers.claude.backfilled, true);
  assert.deepEqual(restored.providers.claude.scanned.k, { g: '10:20', c: '2026-11-01' });
  assert.deepEqual(Object.keys(restored.providers.claude.days).sort(), ['2024-01-01', '2026-11-01']);
  assert.equal(restored.providers.claude.coverageStart, '2024-01-01');
  pruneStore(restored, at('2026-11-23'));
  assert.deepEqual(Object.keys(restored.providers.claude.days), ['2026-11-01']);

  const messy = normalizeStore({
    version: DAILY_STORE_VERSION,
    providers: { codex: { days: {
      bad: { src: {} },
      '2026-11-02': { src: { x: { i: 's', m: { m1: { nope: [1, 2] } } } } },
      '2026-11-03': { src: { x: { i: 's', m: { m1: { 's0~100000': [5, 0, 0, 0, 0, 1] } } } } }
    } } }
  });
  assert.deepEqual(Object.keys(messy.providers.codex.days), ['2026-11-03']);
  assert.equal(messy.providers.codex.days['2026-11-03'].t, 5);
});

test('merging two stores (rename migration) takes the larger of each source and keeps the rest', () => {
  const a = normalizeStore(null);
  const b = normalizeStore(null);
  ingestEntries(a.providers.codex, [plain('2026-09-01', 100, { source: 'r1', sessionId: 'r1' })], { provider: 'codex' });
  ingestEntries(b.providers.codex, [
    plain('2026-09-01', 100, { source: 'r1', sessionId: 'r1' }),
    plain('2026-09-01', 30, { source: 'r2', sessionId: 'r2', hour: 18 }),
    plain('2026-08-01', 7, { source: 'r0', sessionId: 'r0' })
  ], { provider: 'codex' });
  assert.equal(mergeStores(a, b), true);
  assert.equal(a.providers.codex.days['2026-09-01'].t, 130);
  assert.equal(a.providers.codex.days['2026-08-01'].t, 7);
  assert.equal(a.providers.codex.coverageStart, '2026-08-01');
  assert.equal(mergeStores(a, b), false);
});

// 修复手册第 07 项。
test('costs keep full precision until display: seven days of $0.004 show as $0.03', () => {
  const days = [];
  for (let i = 1; i <= 7; i += 1) {
    const day = `2026-11-0${i}`;
    const record = buildDayRecords([plain(day, 2_000, { model: 'gpt-6-sol', source: `r${i}`, sessionId: `r${i}` })], { provider: 'codex' })[day];
    days.push(summarizeDayRecord(day, record));
  }
  const total = days.reduce((sum, day) => sum + day.costUsd, 0);
  assert.ok(Math.abs(total - 0.028) < 1e-12, String(total));
  const view = CARDS.sumRange(new Map(days.map((day) => [day.day, CARDS.normalizeDay ? CARDS.normalizeDay(day) : day])), new Date(at('2026-11-01', 0)), new Date(at('2026-11-07', 0)));
  assert.equal(CARDS.formatUsd(view.costUsd), '$0.03');
});

test('prompt-length tiers follow the price table, including thresholds the table adds later', () => {
  const table = {
    'gpt-test-tiered': {
      litellm_provider: 'openai', mode: 'chat',
      input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, cache_read_input_token_cost: 1e-7,
      input_cost_per_token_above_64k_tokens: 2e-6
    }
  };
  const call = (day, prompt, source) => plain(day, prompt, { model: 'gpt-test-tiered', source, sessionId: source });
  // 记录时价格表里还没有 64K 这一档：80K 的请求存在 (0, 100000] 档里。
  const before = buildDayRecords([call('2026-11-05', 80_000, 'x')], { provider: 'codex' })['2026-11-05'];
  setDynamicPrices({ ...normalizeLiteLlmTable(table), fetchedAt: Date.now() });
  try {
    assert.deepEqual(promptBucketOf(63_999), { lo: 0, hi: 64_000 });
    assert.deepEqual(promptBucketOf(64_000), { lo: 0, hi: 64_000 });
    assert.deepEqual(promptBucketOf(64_001), { lo: 64_000, hi: 100_000 });
    const live = entryCostUsd(call('2026-11-05', 80_000, 'x'));
    assert.ok(Math.abs(live - 0.16) < 1e-12, String(live));
    // 有这一档以后记下的：精确，和实时估价一致。
    for (const prompt of [63_999, 64_000, 64_001, 80_000]) {
      const record = buildDayRecords([call('2026-11-06', prompt, `p${prompt}`)], { provider: 'codex' })['2026-11-06'];
      const archived = summarizeDayRecord('2026-11-06', record);
      assert.ok(Math.abs(archived.costUsd - entryCostUsd(call('2026-11-06', prompt, 'p'))) < 1e-12, `prompt ${prompt}`);
      assert.equal(archived.costEstimated, undefined);
    }
    // 门槛是后来才有的：旧记录给出范围，实时价落在范围里。
    const old = summarizeDayRecord('2026-11-05', before);
    assert.equal(old.costEstimated, true);
    assert.ok(old.costUsd <= live + 1e-12 && live <= old.costUsdHigh + 1e-12, `${old.costUsd}–${old.costUsdHigh} vs ${live}`);
    assert.equal(CARDS.formatCostRange({ costUsd: old.costUsd, costUsdHigh: old.costUsdHigh, costEstimated: true }), '$0.08–$0.16');
  } finally {
    setDynamicPrices(null);
  }
});

test('a new price threshold does not count the same entries twice (3.0.3)', () => {
  // 一条 15 万 token 提示的记录：先按内置分档（128K~200K）记下，价格表多了 150K 这道门槛后再并一次，合计不能翻倍。
  const entry = {
    ts: new Date(2026, 9, 2, 10).getTime(), source: 'claude:/a', sessionId: 'a', model: 'claude-sonnet-5-5',
    baseInputTokens: 150_000, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cachedInputTokens: 0, outputTokens: 1_010
  };
  const store = normalizeStore(null).providers.claude;
  ingestEntries(store, [entry], { provider: 'claude' });
  const before = store.days['2026-10-02'].t;
  setDynamicPrices({
    ...normalizeLiteLlmTable({
      'claude-sonnet-5-5': {
        litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5,
        input_cost_per_token_above_150k_tokens: 6e-6, output_cost_per_token_above_150k_tokens: 2.25e-5
      }
    }),
    fetchedAt: Date.now()
  });
  try {
    ingestEntries(store, [entry], { provider: 'claude' });
    assert.equal(store.days['2026-10-02'].t, before);
    assert.equal(Object.keys(store.days['2026-10-02'].src[Object.keys(store.days['2026-10-02'].src)[0]].m['claude-sonnet-5-5']).length, 1);
  } finally {
    setDynamicPrices(null);
  }
  // 回到内置表再并一次也一样。
  ingestEntries(store, [entry], { provider: 'claude' });
  assert.equal(store.days['2026-10-02'].t, before);
  // 同一套分档里新出现的档（这一天后来又有一条更短的提示）照常累加。
  ingestEntries(store, [entry, { ...entry, ts: entry.ts + 1000, baseInputTokens: 1_000 }], { provider: 'claude' });
  assert.equal(store.days['2026-10-02'].t, before + 2_010);
});

test('Cowork sources do not count as covering a 3.0.1 summary (3.0.3)', () => {
  // 3.0.1 只算 Claude Code：这一天的旧汇总 1150，Claude Code 的日志删了，只剩 3.0.2 起才统计的 Cowork 1380。
  const raw = {
    version: DAILY_STORE_VERSION,
    providers: {
      claude: {
        days: {
          '2026-07-09': {
            src: { k1: { i: 'cw', c: 1, m: { 'claude-opus-5': { 's0~100000': [0, 0, 0, 1380, 0, 1] } } } },
            lb: { s: 1, m: { 'claude-opus-5': { s0: [0, 0, 0, 1150, 0, 1] } } }
          }
        }
      }
    }
  };
  const day = normalizeStore(raw).providers.claude.days['2026-07-09'];
  assert.equal(day.t, 2530);
  assert.ok(day.lb, 'the old summary is kept');
  // 存回去再读，Cowork 标记还在。
  const again = normalizeStore(JSON.parse(serializeStore(normalizeStore(raw)))).providers.claude.days['2026-07-09'];
  assert.equal(again.t, 2530);
  assert.equal(again.src.k1.c, 1);
});

test('a record 3.0.2 doubled with two tier schemes is repaired when it comes in again (3.0.5)', () => {
  const ts = new Date(2026, 10, 20, 12).getTime();
  const day = '2026-11-20';
  const entry = { ts, source: 'codex:s', sessionId: 's', model: 'gpt-6-sol', baseInputTokens: 160000, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cachedInputTokens: 0, outputTokens: 10 };
  const fresh = normalizeStore(null).providers.codex;
  ingestEntries(fresh, [entry], { provider: 'codex' });
  const truth = fresh.days[day].t;
  const tiers = Object.values(fresh.days[day].src)[0].m['gpt-6-sol'];
  const [key] = Object.keys(tiers);
  const range = parseTierKey(key);
  // 3.0.2：门槛变了，同一批记录在另一套（区间重叠的）键下又记了一份
  tiers[`s${Math.max(0, range.lo - 1000)}~${Number.isFinite(range.hi) ? range.hi + 1000 : ''}`] = tiers[key].slice();
  const doubled = normalizeStore(JSON.parse(serializeStore({ version: 2, providers: { codex: fresh } }))).providers.codex;
  assert.equal(doubled.days[day].t, truth * 2);
  ingestEntries(doubled, [{ ...entry }], { provider: 'codex' });
  assert.equal(doubled.days[day].t, truth);
  assert.deepEqual(Object.keys(Object.values(doubled.days[day].src)[0].m['gpt-6-sol']), [key]);
});
