const test = require('node:test');
const assert = require('node:assert/strict');
const week = require('../src/mobile/token-week.js');

function day(date, models, extra = 0) {
  const tokens = models.reduce((sum, [, value]) => sum + value, 0) + extra;
  return { day: date, tokens, models: models.map(([model, value]) => ({ model, value })) };
}

const DAYS = [
  day('2026-11-15', [['claude-opus-5-5', 300], ['claude-sonnet-5-5', 50]]),
  day('2026-11-16', [['claude-fable-5-2', 500], ['claude-opus-5-5', 200]], 20),
  day('2026-11-17', [['claude-haiku-5-5', 40]]),
  day('2026-11-18', []),
  day('2026-11-19', [['claude-fable-5-2', 900], ['claude-sonnet-5-5', 100]]),
  day('2026-11-20', [['claude-opus-5-5', 400], ['claude-fable-5-2', 60]]),
  day('2026-11-21', [['claude-fable-5-2', 250], ['claude-opus-5-5', 120]])
];

test('every model gets its own slot and the strongest of each family gets the family color', () => {
  const series = week.weekSeries(DAYS);
  assert.deepEqual(series.named, ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
  // Fable 是 Claude 最强的一档，用 Claude 的代表色；其余按用量依次取区分色，不再并成「其他」。
  assert.equal(series.slots.get('claude-fable-5-2'), 'claude');
  assert.equal(series.slots.get('claude-opus-5-5'), 'p1');
  assert.equal(series.slots.get('claude-sonnet-5-5'), 'p2');
  assert.equal(series.slots.get('claude-haiku-5-5'), 'p3');
  // 只有没记型号的 20 进灰色那一段。
  assert.equal(series.hasOther, true);
});

test('the strongest model keeps the family color even when it is used less', () => {
  const series = week.weekSeries([day('2026-11-21', [['gpt-6.2-sol', 50], ['gpt-6.2-astra', 30], ['gpt-6-astra', 20]])]);
  assert.deepEqual(series.named, ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-astra']);
  assert.equal(series.slots.get('gpt-6.2-astra'), 'gpt');
  assert.equal(series.slots.get('gpt-6.2-sol'), 'p1');
  assert.equal(series.slots.get('gpt-6-astra'), 'p2');
  assert.equal(series.hasOther, false);
});

test('antigravity mixes three families and each strongest model gets its own family color', () => {
  const series = week.weekSeries([day('2026-11-29', [
    ['gemini-4-hydrogen', 50],
    ['gemini-4-neon', 20],
    ['gemini-4-carbon', 15],
    ['claude-opus-5-5-high', 10],
    ['claude-sonnet-5-5', 4],
    ['gpt-oss-120b', 5]
  ])]);
  assert.equal(series.slots.get('gemini-4-neon'), 'google');
  assert.equal(series.slots.get('claude-opus-5-5-high'), 'claude');
  assert.equal(series.slots.get('gpt-oss-120b'), 'gpt');
  assert.equal(series.slots.get('gemini-4-hydrogen'), 'p1');
  assert.equal(series.slots.get('gemini-4-carbon'), 'p2');
  assert.equal(series.slots.get('claude-sonnet-5-5'), 'p3');
});

test('models outside the three families cycle through the palette', () => {
  const models = Array.from({ length: 10 }, (_, index) => [`kimi-k${index}`, 100 - index]);
  const series = week.weekSeries([day('2026-11-21', models)]);
  assert.equal(series.slots.get('kimi-k0'), 'p1');
  assert.equal(series.slots.get('kimi-k7'), 'p8');
  assert.equal(series.slots.get('kimi-k8'), 'p1');
});

test('unknown model names go to the grey slot instead of getting a color', () => {
  const series = week.weekSeries([day('2026-11-21', [['claude-opus-5-5', 10], ['?', 4]])]);
  assert.deepEqual(series.named, ['claude-opus-5-5']);
  assert.equal(series.hasOther, true);
  assert.deepEqual(week.weekSegments(day('2026-11-21', [['claude-opus-5-5', 10], ['?', 4]]), series), [
    { slot: 'claude', value: 10 },
    { slot: 'other', value: 4 }
  ]);
});

test('ties are broken by name so colors do not flip between renders', () => {
  const series = week.weekSeries([day('2026-11-21', [['b-model', 10], ['a-model', 10]])]);
  assert.deepEqual(series.named, ['a-model', 'b-model']);
  assert.equal(series.slots.get('a-model'), 'p1');
});

test('model strength ranks tiers before versions', () => {
  assert.ok(week.modelStrength('claude-fable-5-2') > week.modelStrength('claude-opus-5-5'));
  assert.ok(week.modelStrength('claude-opus-5-5') > week.modelStrength('claude-opus-5'));
  assert.ok(week.modelStrength('gpt-6-astra') > week.modelStrength('gpt-6.2-sol'));
  assert.ok(week.modelStrength('gpt-6.2-astra') > week.modelStrength('gpt-6-astra'));
  assert.ok(week.modelStrength('gemini-4-neon') > week.modelStrength('gemini-4-carbon'));
  assert.ok(week.modelStrength('gemini-4-hydrogen') > week.modelStrength('gemini-3.8-flash'));
  assert.equal(week.modelFamily('gpt-oss-120b'), 'gpt');
  assert.equal(week.modelFamily('kimi-k3'), null);
});

test('segments stack in usage order and put unattributed tokens on top', () => {
  const series = week.weekSeries(DAYS);
  assert.deepEqual(week.weekSegments(DAYS[1], series), [
    { slot: 'claude', value: 500 },
    { slot: 'p1', value: 200 },
    { slot: 'other', value: 20 }
  ]);
  assert.deepEqual(week.weekSegments(DAYS[2], series), [{ slot: 'p3', value: 40 }]);
  assert.deepEqual(week.weekSegments(DAYS[3], series), []);
});

test('heat levels spread active days over five levels by rank', () => {
  assert.deepEqual(week.heatLevels([0, 5, 10, 10, 20, 40, 80, 0, 1000]), [0, 1, 1, 1, 3, 4, 5, 0, 5]);
  // 只有一天有用量：最深。
  assert.deepEqual(week.heatLevels([0, 3, 0]), [0, 5, 0]);
  // 一两天特别忙时，其余的天不再全挤在最浅一档。
  const levels = week.heatLevels([1000, 900, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.equal(new Set(levels).size, 5);
  assert.deepEqual(week.heatLevels([]), []);
  assert.deepEqual(week.heatLevels([0, null, 'x']), [0, 0, 0]);
});

test('segment sum always equals the day total', () => {
  const series = week.weekSeries(DAYS);
  for (const item of DAYS) {
    const sum = week.weekSegments(item, series).reduce((total, segment) => total + segment.value, 0);
    assert.equal(sum, item.tokens);
  }
});

test('bar heights scale to the busiest day with a 4% floor for small days', () => {
  const heights = week.barHeights([{ total: 1000 }, { total: 500 }, { total: 1 }, { total: 0 }]);
  assert.deepEqual(heights, [100, 50, 4, 0]);
  assert.deepEqual(week.barHeights([{ total: 0 }, { total: 0 }]), [0, 0]);
});

test('model names follow the radar page style', () => {
  assert.equal(week.formatModelName('gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.equal(week.formatModelName('gpt-6.2'), 'GPT-6.2');
  assert.equal(week.formatModelName('claude-opus-5-5'), 'Opus 5.5');
  assert.equal(week.formatModelName('claude-fable-5-2-20261101'), 'Fable 5.2');
  assert.equal(week.formatModelName('kimi-k3'), 'kimi-k3');
});
