const test = require('node:test');
const assert = require('node:assert/strict');
const CE = require('../src/cowork-estimate.js');

// 3.0.2：在云端跑的 Cowork 不在本机留日志，按官方「各入口占周额度」折算后并进 Token 活动。
const BREAKDOWN = {
  rows: [
    { key: 'claude_code', sharePercent: 56, limitPercent: 7 },
    { key: 'chat', sharePercent: 0, limitPercent: 0 },
    { key: 'cowork', sharePercent: 44, limitPercent: 6 }
  ]
};
const WEEK = { usedPercent: 12, usedPrecise: 12.1 };

test('points use share × precise weekly percent, falling back to the rounded figure', () => {
  assert.ok(Math.abs(CE.surfacePoints(BREAKDOWN, WEEK, 'cowork') - 5.324) < 1e-9);
  assert.ok(Math.abs(CE.surfacePoints(BREAKDOWN, WEEK, 'claude_code') - 6.776) < 1e-9);
  assert.equal(CE.surfacePoints({ rows: [{ key: 'cowork', limitPercent: 6 }] }, WEEK, 'cowork'), 6);
  assert.equal(CE.surfacePoints(BREAKDOWN, WEEK, 'missing'), null);
  assert.equal(CE.surfacePoints(null, WEEK, 'cowork'), null);
});

test('calibration needs enough local Claude Code usage', () => {
  assert.deepEqual(CE.calibrate({ localTokens: 1_000_000, localCostUsd: 20, claudeCodePoints: 4 }), { tokensPerPoint: 250_000, usdPerPoint: 5 });
  assert.equal(CE.calibrate({ localTokens: 1_000_000, localCostUsd: 20, claudeCodePoints: 0.2 }), null);
  assert.equal(CE.calibrate({ localTokens: 0, localCostUsd: 0, claudeCodePoints: 4 }), null);
  assert.equal(CE.calibrate({ localTokens: 100, localCostUsd: null, claudeCodePoints: 2 }).usdPerPoint, null);
});

test('increases within one weekly window are booked on the day they are seen', () => {
  const store = CE.normalizeStore(null);
  const ratio = { tokensPerPoint: 1_000_000, usdPerPoint: 10 };
  let result = CE.recordSample(store, { windowStart: 1000, points: 2, day: '2026-12-02', ratio });
  assert.deepEqual(result, { changed: true, daysChanged: true });
  // 读数抖动（取整）往下掉：不记。
  result = CE.recordSample(store, { windowStart: 1000, points: 1.9, day: '2026-12-02', ratio });
  assert.equal(result.daysChanged, false);
  CE.recordSample(store, { windowStart: 1000, points: 3, day: '2026-12-02', ratio });
  CE.recordSample(store, { windowStart: 1000, points: 4.5, day: '2026-12-03', ratio: { tokensPerPoint: 2_000_000, usdPerPoint: 20 } });
  assert.equal(store.days['2026-12-02'].points, 3);
  assert.equal(store.days['2026-12-03'].points, 1.5);
  // 每天按当天记下的比例折算，后来比例变了，旧日子不跟着变。
  assert.deepEqual(CE.estimateForDay(store, '2026-12-02'), { points: 3, tokens: 3_000_000, costUsd: 30 });
  assert.deepEqual(CE.estimateForDay(store, '2026-12-03'), { points: 1.5, tokens: 3_000_000, costUsd: 30 });
  // 新的一周从 0 算起。
  CE.recordSample(store, { windowStart: 1000 + 7 * 86_400_000, points: 0.5, day: '2026-12-09', ratio });
  assert.equal(store.days['2026-12-09'].points, 0.5);
  assert.equal(store.points, 0.5);
  // 存档能原样读回。
  const again = CE.normalizeStore(JSON.parse(JSON.stringify(store)));
  assert.deepEqual(again.days, store.days);
  assert.equal(again.window, 1000 + 7 * 86_400_000);
});

test('without any calibration the points are kept and tokens show up once a ratio exists', () => {
  const store = CE.normalizeStore(null);
  CE.recordSample(store, { windowStart: 1, points: 2, day: '2026-12-02', ratio: null });
  assert.equal(CE.estimateForDay(store, '2026-12-02').tokens, 0);
  assert.deepEqual(CE.mergeIntoDays([], store), []);
  CE.recordSample(store, { windowStart: 1, points: 2, day: '2026-12-02', ratio: { tokensPerPoint: 100, usdPerPoint: null } });
  assert.equal(CE.estimateForDay(store, '2026-12-02').tokens, 200);
});

test('merging adds a Cowork segment and totals, creates Cowork-only days, and never doubles', () => {
  const store = CE.normalizeStore({
    window: 1,
    points: 3,
    days: { '2026-12-01': { points: 1, tokensPerPoint: 1000, usdPerPoint: 2 }, '2026-12-02': { points: 2, tokensPerPoint: 1000, usdPerPoint: 2 } }
  });
  const days = [{ day: '2026-12-02', value: 500, tokens: 1000, costUsd: 1, models: [{ model: 'claude-opus-5-5', value: 1000, costUsd: 1 }] }];
  const merged = CE.mergeIntoDays(days, store, { fromDay: '2026-11-03' });
  assert.deepEqual(merged.map((day) => day.day), ['2026-12-01', '2026-12-02']);
  const today = merged[1];
  assert.equal(today.tokens, 3000);
  assert.equal(today.costUsd, 5);
  assert.equal(today.value, 1500);
  assert.deepEqual(today.models.map((model) => [model.model, model.value]), [['glaudex:cowork-estimate', 2000], ['claude-opus-5-5', 1000]]);
  assert.equal(merged[0].tokens, 1000);
  assert.equal(merged[0].threads, 0);
  // 再并一次（比如同一份数据重算）结果不变。
  assert.deepEqual(CE.mergeIntoDays(merged, store, { fromDay: '2026-11-03' }), merged);
  // 范围外的天不动。
  assert.deepEqual(CE.mergeIntoDays(days, store, { fromDay: '2026-12-02', toDay: '2026-12-02' }), days);
});

test('today picks up the conversion ratio once it becomes available', () => {
  const store = CE.normalizeStore(null);
  CE.recordSample(store, { windowStart: 1, points: 2, day: '2026-12-02', ratio: null });
  const result = CE.recordSample(store, { windowStart: 1, points: 2, day: '2026-12-02', ratio: { tokensPerPoint: 100, usdPerPoint: 1 } });
  assert.equal(result.daysChanged, true);
  assert.equal(CE.estimateForDay(store, '2026-12-02').tokens, 200);
  // 比例只差一点点：存下来，但不必重画。
  assert.equal(CE.recordSample(store, { windowStart: 1, points: 2, day: '2026-12-02', ratio: { tokensPerPoint: 101, usdPerPoint: 1 } }).daysChanged, false);
  // 昨天那一项不跟着今天的比例变。
  CE.recordSample(store, { windowStart: 1, points: 3, day: '2026-12-03', ratio: { tokensPerPoint: 500, usdPerPoint: 1 } });
  assert.equal(CE.estimateForDay(store, '2026-12-02').tokens, 202);
});

test('a window start that jitters by fractions of a second is still the same week', () => {
  const store = CE.normalizeStore(null);
  const ratio = { tokensPerPoint: 100, usdPerPoint: 1 };
  CE.recordSample(store, { windowStart: 1796212800998, points: 5.67, day: '2026-12-02', ratio });
  CE.recordSample(store, { windowStart: 1796212800763, points: 5.754, day: '2026-12-02', ratio });
  assert.equal(store.days['2026-12-02'].points, 5.754);
  // 真的换了一周（差 7 天）才从 0 算起。
  CE.recordSample(store, { windowStart: 1796212800763 + 7 * 86_400_000, points: 1, day: '2026-12-09', ratio });
  assert.equal(store.days['2026-12-09'].points, 1);
});
