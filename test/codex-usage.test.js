const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeUsage, parseUsedPercent } = require('../src/codex-usage.js');
const pace = require('../src/mobile/usage-pace.js');

const NOW = 1_800_000_000_000;
const now = () => NOW;
const week = (used) => ({ used_percent: used, limit_window_seconds: 604800, reset_after_seconds: 3600 });
const five = (used) => ({ used_percent: used, limit_window_seconds: 18000, reset_after_seconds: 600 });
const usage = (...windows) => ({ plan_type: 'pro', rate_limit: { primary_window: windows[0] || null, secondary_window: windows[1] || null } });

// 修复手册第 06 项。
test('a real 0% used window shows 100% remaining', () => {
  const result = normalizeUsage(usage(five(0), week(0)), null, null, { now });
  assert.equal(result.primaryWindow.usedPercent, 0);
  assert.equal(result.primaryWindow.remainingPercent, 100);
  assert.equal(result.primaryWindow.stale, undefined);
  assert.equal(result.secondaryWindow.asOf, NOW);
});

test('missing, null, empty or non-numeric used_percent is never read as 0%', () => {
  for (const bad of [undefined, null, '', '  ', 'abc', NaN, -5, {}, []]) {
    const windowValue = week(bad);
    if (bad === undefined) delete windowValue.used_percent;
    const fresh = normalizeUsage(usage(windowValue), null, null, { now });
    assert.equal(fresh.secondaryWindow, null, `fresh ${JSON.stringify(bad)}`);
    // 有上一次的有效值：沿用它，标成 stale，带上那次的时间。
    const previous = { primaryWindow: null, secondaryWindow: { usedPercent: 42, remainingPercent: 58, resetAt: NOW + 1, asOf: NOW - 60_000 } };
    const kept = normalizeUsage(usage(windowValue), null, previous, { now });
    assert.equal(kept.secondaryWindow.usedPercent, 42, `kept ${JSON.stringify(bad)}`);
    assert.equal(kept.secondaryWindow.stale, true);
    assert.equal(kept.secondaryWindow.asOf, NOW - 60_000);
    // 沿用的值不做节奏预测（提醒和额度采样在主进程里同样跳过 stale）。
    assert.equal(pace.computePace(kept.secondaryWindow, { durationMs: 604_800_000, now: NOW }), null);
  }
});

test('numeric strings are accepted and values over 100 count as fully used', () => {
  assert.equal(parseUsedPercent('37.4'), 37.4);
  assert.equal(parseUsedPercent(120), 100);
  assert.equal(parseUsedPercent(-1), null);
  const result = normalizeUsage(usage(five('12'), week('99.6')), null, null, { now });
  assert.equal(result.primaryWindow.usedPercent, 12);
  assert.equal(result.secondaryWindow.usedPercent, 100);
});

test('5-hour "unlimited" comes only from a confirmed weekly-only structure', () => {
  // 只回一个周窗口：5 小时无限制，哪怕这次周窗口的百分比读不出来。
  assert.equal(normalizeUsage(usage(week(30)), null, null, { now }).fiveHourUnlimited, true);
  assert.equal(normalizeUsage(usage(week(undefined)), null, null, { now }).fiveHourUnlimited, true);
  // 窗口长度读不出来、或者两个窗口都在：不算无限制。
  assert.equal(normalizeUsage(usage({ used_percent: 30 }), null, null, { now }).fiveHourUnlimited, false);
  assert.equal(normalizeUsage(usage(five(10), week(30)), null, null, { now }).fiveHourUnlimited, false);
});

test('a response without rate_limit is still rejected', () => {
  assert.throws(() => normalizeUsage({ plan_type: 'pro' }, null, null, { invalidMessage: 'bad' }), /bad/);
});
