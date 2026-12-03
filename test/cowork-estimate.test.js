const test = require('node:test');
const assert = require('node:assert/strict');
const CE = require('../src/cowork-estimate.js');

// 3.0.2 起：在云端跑的 Cowork 不在本机留日志，按官方「各入口占周额度」折算后并进 Token 活动。
// 3.0.3 起：按 Fable / Opus 分开换算（Fable 每美元扣的额度约是 Opus 的 1.9 倍，每个 token 的费用也高得多）。
const near = (actual, expected, tolerance = 1e-6) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} ≉ ${expected}`);

const BREAKDOWN = {
  rows: [
    { key: 'claude_code', sharePercent: 56, limitPercent: 7 },
    { key: 'chat', sharePercent: 0, limitPercent: 0 },
    { key: 'cowork', sharePercent: 44, limitPercent: 6 }
  ]
};
const WEEK = { usedPercent: 12, usedPrecise: 12.1 };

// 本机 2026-12-03 10:09 的真实读数（周额度 25.0%，Fable 限额 28.6%、占周额度 50%）和本机日志的汇总。
const REAL_BREAKDOWN = {
  rows: [
    { key: 'claude_code', sharePercent: 53 },
    { key: 'chat', sharePercent: 0 },
    { key: 'cowork', sharePercent: 46 },
    { key: 'claude_duet', sharePercent: 1 },
    { key: 'other', sharePercent: 0 }
  ]
};
const REAL_WEEK = { usedPercent: 25, usedPrecise: 25, resetAt: 1_797_000_000_000 };
const REAL_FABLE = { usedPercent: 29, usedPrecise: 28.6, allowancePercent: 50, resetAt: 1_797_000_000_000 };
const REAL_LOCAL = {
  code: { fable: { usd: 18.86, tokens: 14.1e6 }, other: { usd: 149.14, tokens: 394.8e6 } },
  coworkLocal: { fable: { usd: 0, tokens: 0 }, other: { usd: 0, tokens: 0 } },
  mix: { fable: { usd: 1273.48, tokens: 1079.2e6 }, other: { usd: 2746.1, tokens: 6146.2e6 } }
};

test('points use share × precise weekly percent, falling back to the rounded figure', () => {
  near(CE.surfacePoints(BREAKDOWN, WEEK, 'cowork'), 5.324);
  near(CE.surfacePoints(BREAKDOWN, WEEK, 'claude_code'), 6.776);
  assert.equal(CE.surfacePoints({ rows: [{ key: 'cowork', limitPercent: 6 }] }, WEEK, 'cowork'), 6);
  assert.equal(CE.surfacePoints(BREAKDOWN, WEEK, 'missing'), null);
  assert.equal(CE.surfacePoints(null, WEEK, 'cowork'), null);
});

test('local summary splits Fable from other models, the week from the 30-day mix, and local Cowork from Claude Code', () => {
  const entries = [
    { ts: 50, model: 'claude-fable-5-2', tokens: 100, cost: 1 },
    { ts: 150, model: 'claude-opus-5-5', tokens: 1000, cost: 2 },
    { ts: 160, model: 'claude-mythos-5', tokens: 10, cost: 0.5, cowork: true },
    { ts: 170, model: 'mystery', tokens: 999, cost: null },
    { ts: 5, model: 'claude-opus-5-5', tokens: 7, cost: 7 }
  ];
  const summary = CE.summarizeLocal(entries, {
    weekStart: 100,
    weekEnd: 200,
    mixFrom: 10,
    costOf: (entry) => entry.cost,
    isLocalCowork: (entry) => entry.cowork === true
  });
  assert.deepEqual(summary.code, { fable: { usd: 0, tokens: 0 }, other: { usd: 2, tokens: 1000 } });
  assert.deepEqual(summary.coworkLocal, { fable: { usd: 0.5, tokens: 10 }, other: { usd: 0, tokens: 0 } });
  // 近 30 天的组成：本周以前的 Fable 也算，太早的（ts 5）和没定价的不算。
  assert.deepEqual(summary.mix, { fable: { usd: 1.5, tokens: 110 }, other: { usd: 2, tokens: 1000 } });
  assert.equal(CE.modelClass('claude-fable-5-2'), 'fable');
  assert.equal(CE.modelClass('claude-opus-5-5'), 'other');
});

test('real reading: cloud is all Fable, so both per-point rates and the Fable weight come out', () => {
  const sample = CE.estimateSample({ breakdown: REAL_BREAKDOWN, weekly: REAL_WEEK, fable: REAL_FABLE, local: REAL_LOCAL });
  near(sample.points, 11.5);
  near(sample.fablePoints, 11.5);
  // Opus 每点 13.94 美元（12-02 晚另一次读数解出来的也是 13.95），Fable 约 1.88 倍。
  near(sample.calibration.usdPerPoint, 13.94, 0.01);
  near(sample.learnedWeight, 1.885, 0.002);
  near(sample.calibration.fableWeight, sample.learnedWeight);
  near(sample.calibration.usdPerToken.fable, 1273.48 / 1079.2e6, 1e-12);
  near(sample.calibration.usdPerToken.other, 2746.1 / 6146.2e6, 1e-12);
});

test('an early reading without local Fable keeps the cloud all-Fable but cannot learn the weight', () => {
  const sample = CE.estimateSample({
    breakdown: BREAKDOWN,
    weekly: { ...WEEK, resetAt: 1 },
    fable: { usedPrecise: 10.7, allowancePercent: 50, resetAt: 1 },
    local: { ...REAL_LOCAL, code: { fable: { usd: 0, tokens: 0 }, other: { usd: 94.15, tokens: 250e6 } } },
    fableWeight: 1.9
  });
  near(sample.points, 5.324);
  near(sample.fablePoints, 5.324);
  assert.equal(sample.learnedWeight, null);
  // 用以前学到的倍数；Claude Code 全是 Opus，每点的费用不受它影响。
  near(sample.calibration.usdPerPoint, 94.15 / 6.776, 1e-9);
  assert.equal(sample.calibration.fableWeight, 1.9);
});

test('when part of the cloud usage is Opus, the Fable share comes from the Fable limit and the known weight', () => {
  // 周 20%：Claude Code 50%（10 点，全是本机 Opus，100 美元）、Cowork 50%（10 点）；Fable 限额 8% × 50% = 4 点。
  const sample = CE.estimateSample({
    breakdown: { rows: [{ key: 'claude_code', sharePercent: 50 }, { key: 'cowork', sharePercent: 50 }] },
    weekly: { usedPrecise: 20 },
    fable: { usedPrecise: 8, allowancePercent: 50 },
    local: { code: { fable: { usd: 0, tokens: 0 }, other: { usd: 100, tokens: 1e6 } }, mix: REAL_LOCAL.mix },
    fableWeight: 2
  });
  near(sample.points, 10);
  near(sample.fablePoints, 4);
  assert.equal(sample.learnedWeight, null);
  near(sample.calibration.usdPerPoint, 10);
});

test('without a usable Fable limit the split stays unknown; local Cowork logs are taken off the cloud points', () => {
  const local = {
    code: { fable: { usd: 0, tokens: 0 }, other: { usd: 100, tokens: 1e6 } },
    coworkLocal: { fable: { usd: 0, tokens: 0 }, other: { usd: 20, tokens: 2e5 } },
    mix: REAL_LOCAL.mix
  };
  const weekly = { usedPrecise: 20, resetAt: 10 * 86_400_000 };
  const breakdown = { rows: [{ key: 'claude_code', sharePercent: 50 }, { key: 'cowork', sharePercent: 50 }] };
  // 没有占周额度的比例。
  let sample = CE.estimateSample({ breakdown, weekly, fable: { usedPrecise: 8 }, local });
  assert.equal(sample.fablePoints, null);
  // 本机 Cowork 20 美元 = 2 点，云端剩 8 点。
  near(sample.points, 8);
  // Fable 限额是另一个周期的：不拿来分。
  sample = CE.estimateSample({ breakdown, weekly, fable: { usedPrecise: 8, allowancePercent: 50, resetAt: 3 * 86_400_000 }, local });
  assert.equal(sample.fablePoints, null);
  // 没有 Cowork 那一行：读数不够。
  assert.equal(CE.estimateSample({ breakdown: { rows: [] }, weekly, local }), null);
  // Claude Code 点数太少：比例不稳，不给。
  sample = CE.estimateSample({ breakdown: { rows: [{ key: 'claude_code', sharePercent: 1 }, { key: 'cowork', sharePercent: 99 }] }, weekly: { usedPrecise: 20 }, local });
  assert.equal(sample.calibration, null);
});

test('increases are booked on the day they are seen, split by model, and converted per model', () => {
  const store = CE.normalizeStore(null);
  const calibration = { usdPerPoint: 14, fableWeight: 2, usdPerToken: { fable: 1e-6, other: 4e-7 } };
  let result = CE.recordSample(store, { windowStart: 1000, points: 4, fablePoints: 4, day: '2026-12-02', calibration });
  assert.deepEqual(result, { changed: true, daysChanged: true });
  // 读数抖动（取整）往下掉：不记。
  result = CE.recordSample(store, { windowStart: 1000, points: 3.9, fablePoints: 3.9, day: '2026-12-02', calibration });
  assert.equal(result.daysChanged, false);
  // 第二天：又涨 2 点，其中 Fable 1 点、Opus 1 点。
  CE.recordSample(store, { windowStart: 1000, points: 6, fablePoints: 5, day: '2026-12-03', calibration });
  assert.deepEqual([store.days['2026-12-02'].points, store.days['2026-12-02'].fable], [4, 4]);
  assert.deepEqual([store.days['2026-12-03'].points, store.days['2026-12-03'].fable], [2, 1]);
  const day2 = CE.estimateForDay(store, '2026-12-02');
  assert.deepEqual(day2.parts.map((part) => part.key), [CE.COWORK_FABLE_KEY]);
  // Fable 每点 14 ÷ 2 = 7 美元，4 点 28 美元，每个 token 1e-6 美元。
  near(day2.costUsd, 28);
  assert.equal(day2.tokens, 28_000_000);
  const day3 = CE.estimateForDay(store, '2026-12-03');
  assert.deepEqual(day3.parts.map((part) => [part.key, part.tokens]), [
    [CE.COWORK_FABLE_KEY, 7_000_000],
    [CE.COWORK_OPUS_KEY, 35_000_000]
  ]);
  near(day3.costUsd, 21);
  // 新的一周从 0 算起。
  CE.recordSample(store, { windowStart: 1000 + 7 * 86_400_000, points: 0.5, fablePoints: 0, day: '2026-12-09', calibration });
  assert.deepEqual([store.days['2026-12-09'].points, store.days['2026-12-09'].fable], [0.5, 0]);
  // 存档能原样读回。
  const again = CE.normalizeStore(JSON.parse(JSON.stringify(store)));
  assert.deepEqual(again.days, store.days);
  assert.deepEqual(again.seen, store.seen);
  assert.equal(again.window, 1000 + 7 * 86_400_000);
});

test('a 3.0.2 store is read as unsplit points and split by the next Fable reading', () => {
  // 本机真实的 3.0.2 存档（12-02 那一项是手动从 12-03 挪回来的）。
  const store = CE.normalizeStore({
    version: 1,
    window: 1796212799592,
    points: 11.562,
    ratio: { tokensPerPoint: 31385695.59, usdPerPoint: 12.77 },
    days: {
      '2026-12-02': { points: 5.694, tokensPerPoint: 38509220.97, usdPerPoint: 14.43 },
      '2026-12-03': { points: 5.868, tokensPerPoint: 31385695.59, usdPerPoint: 12.77 }
    }
  });
  assert.equal(store.version, 2);
  assert.equal(store.seen.total, 11.562);
  assert.equal(store.seen.fable, null);
  // 还不知道型号：单列「型号未定」，token 按 3.0.2 的比例。
  assert.deepEqual(CE.estimateForDay(store, '2026-12-02').parts.map((part) => [part.key, part.tokens]), [[CE.COWORK_MODEL_KEY, Math.round(5.694 * 38509220.97)]]);
  const sample = CE.estimateSample({ breakdown: REAL_BREAKDOWN, weekly: REAL_WEEK, fable: REAL_FABLE, local: REAL_LOCAL });
  const result = CE.recordSample(store, {
    windowStart: 1796212800549,
    points: sample.points,
    fablePoints: sample.fablePoints,
    day: '2026-12-03',
    calibration: sample.calibration,
    learnedWeight: sample.learnedWeight
  });
  // 读数 11.5 没超过已记的 11.562：不加点，但型号和比例更新了，两天都要重画。
  assert.deepEqual(result, { changed: true, daysChanged: true });
  assert.equal(store.days['2026-12-02'].points, 5.694);
  near(store.weight, 1.885, 0.002);
  const day2 = CE.estimateForDay(store, '2026-12-02');
  assert.deepEqual(day2.parts.map((part) => part.key), [CE.COWORK_FABLE_KEY]);
  // 12-02 那天记下的 Opus 每点 14.43 美元，Fable 按学到的倍数折。
  near(day2.costUsd, (5.694 * 14.43) / store.weight, 1e-6);
  near(day2.tokens, (5.694 * 14.43) / store.weight / (1273.48 / 1079.2e6), 1);
  // 今天这一项跟着用最新的比例。
  near(CE.estimateForDay(store, '2026-12-03').costUsd, (5.868 * sample.calibration.usdPerPoint) / store.weight, 1e-6);
  // 之后再涨：按读到的 Fable 点数分。
  CE.recordSample(store, { windowStart: 1796212800549, points: 12.562, fablePoints: 12.0, day: '2026-12-03', calibration: sample.calibration });
  assert.equal(store.days['2026-12-03'].fable, 0.438);
  assert.equal(store.days['2026-12-03'].points, 6.868);
});

test('without any calibration the points are kept and tokens show up once a ratio exists', () => {
  const store = CE.normalizeStore(null);
  CE.recordSample(store, { windowStart: 1, points: 2, fablePoints: 2, day: '2026-12-02', calibration: null });
  assert.equal(CE.estimateForDay(store, '2026-12-02').tokens, 0);
  assert.deepEqual(CE.mergeIntoDays([], store), []);
  const result = CE.recordSample(store, { windowStart: 1, points: 2, fablePoints: 2, day: '2026-12-02', calibration: { usdPerPoint: 10, usdPerToken: { fable: 1e-6 } } });
  assert.equal(result.daysChanged, true);
  // 倍数还没学到：按 1 倍。
  assert.equal(CE.estimateForDay(store, '2026-12-02').tokens, 20_000_000);
  // 比例只差一点点：不必重画。
  assert.equal(CE.recordSample(store, { windowStart: 1, points: 2, fablePoints: 2, day: '2026-12-02', calibration: { usdPerPoint: 10.2, usdPerToken: { fable: 1e-6 } } }).daysChanged, false);
  // 昨天那一项不跟着今天的比例变。
  CE.recordSample(store, { windowStart: 1, points: 3, fablePoints: 3, day: '2026-12-03', calibration: { usdPerPoint: 50, usdPerToken: { fable: 1e-6 } } });
  assert.equal(CE.estimateForDay(store, '2026-12-02').tokens, 20_000_000);
  assert.equal(CE.estimateForDay(store, '2026-12-03').tokens, 50_000_000);
});

test('merging adds one segment per model and the totals, creates Cowork-only days, and never doubles', () => {
  const store = CE.normalizeStore({
    version: 2,
    window: 1,
    seen: { total: 3, fable: 2 },
    latest: { usdPerPoint: 2, fableWeight: 2, usdPerToken: { fable: 1e-3, other: 1e-3 }, fableShare: 1 },
    days: {
      '2026-12-01': { points: 1, fable: 1, unsplit: 0, usdPerPoint: 2, fableWeight: 2, usdPerToken: { fable: 1e-3, other: 1e-3 } },
      '2026-12-02': { points: 2, fable: 1, unsplit: 0, usdPerPoint: 2, fableWeight: 2, usdPerToken: { fable: 1e-3, other: 1e-3 } }
    }
  });
  const days = [{ day: '2026-12-02', value: 500, tokens: 1000, costUsd: 1, models: [{ model: 'claude-opus-5-5', value: 1000, costUsd: 1 }] }];
  const merged = CE.mergeIntoDays(days, store, { fromDay: '2026-11-03' });
  assert.deepEqual(merged.map((day) => day.day), ['2026-12-01', '2026-12-02']);
  const today = merged[1];
  // Fable 1 点 = 1 美元 = 1000 token；Opus 1 点 = 2 美元 = 2000 token。
  assert.equal(today.tokens, 4000);
  assert.equal(today.costUsd, 4);
  assert.equal(today.value, 2000);
  assert.deepEqual(today.models.map((model) => [model.model, model.value]), [
    [CE.COWORK_OPUS_KEY, 2000],
    ['claude-opus-5-5', 1000],
    [CE.COWORK_FABLE_KEY, 1000]
  ]);
  assert.equal(merged[0].tokens, 1000);
  assert.equal(merged[0].threads, 0);
  // 再并一次（比如同一份数据重算）结果不变。
  assert.deepEqual(CE.mergeIntoDays(merged, store, { fromDay: '2026-11-03' }), merged);
  // 范围外的天不动。
  assert.deepEqual(CE.mergeIntoDays(days, store, { fromDay: '2026-12-02', toDay: '2026-12-02' }), days);
  assert.ok(CE.isCoworkKey(CE.COWORK_FABLE_KEY) && CE.isCoworkKey(CE.COWORK_MODEL_KEY) && !CE.isCoworkKey('claude-opus-5-5'));
});

test('a window start that jitters by fractions of a second is still the same week', () => {
  const store = CE.normalizeStore(null);
  const calibration = { usdPerPoint: 1, usdPerToken: { fable: 1e-6 } };
  CE.recordSample(store, { windowStart: 1796212800998, points: 5.67, fablePoints: 5.67, day: '2026-12-02', calibration });
  CE.recordSample(store, { windowStart: 1796212800763, points: 5.754, fablePoints: 5.754, day: '2026-12-02', calibration });
  assert.equal(store.days['2026-12-02'].points, 5.754);
  // 真的换了一周（差 7 天）才从 0 算起；学到的倍数跨周保留。
  store.weight = 1.9;
  CE.recordSample(store, { windowStart: 1796212800763 + 7 * 86_400_000, points: 1, fablePoints: 1, day: '2026-12-09', calibration });
  assert.equal(store.days['2026-12-09'].points, 1);
  assert.equal(store.weight, 1.9);
});
