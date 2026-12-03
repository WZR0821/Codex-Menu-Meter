const test = require('node:test');
const assert = require('node:assert/strict');
const { backfillFiles, historyScanNeeded } = require('../src/history-backfill.js');
const { normalizeStore, summarizeDayRecord } = require('../src/daily-store.js');

// 修复手册第 04 项：补入的旧日志要参与历史统计；读失败显示待补全，换回好文件后补齐。
const DAY = 86_400_000;
const NOW = new Date(2026, 11, 2, 12).getTime();
const OLD_TS = NOW - 60 * DAY;
const OLD_DAY = (() => { const d = new Date(OLD_TS); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
const CUTOFF_DAY = '2026-11-03';

function entry(tokens, extra = {}) {
  return { ts: OLD_TS, model: 'gpt-6-sol', sessionId: 's1', baseInputTokens: tokens, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cachedInputTokens: 0, outputTokens: 0, ...extra };
}

// 假的文件系统：files[path] = { size, mtimeMs, entries | error }
function fakeFs(files) {
  return {
    stat: async (file) => {
      if (!files[file]) throw new Error('ENOENT');
      return { size: files[file].size, mtimeMs: files[file].mtimeMs };
    },
    read: async (file) => {
      if (files[file].error) throw new Error('corrupt');
      return files[file].entries.map((item) => ({ ...item }));
    }
  };
}

function run(providerStore, files, extra = {}) {
  const fs = fakeFs(files);
  return backfillFiles(providerStore, Object.keys(files), {
    cutoffDay: CUTOFF_DAY,
    ingest: { provider: 'codex', fromTs: 0 },
    stat: fs.stat,
    read: fs.read,
    // 同一会话移动到归档、压缩成 .zst 后来源名不变。
    sourceOf: (file) => `codex:${file.split('/').pop().replace(/\.jsonl(\.zst)?$/, '')}`,
    prepare: (raw, file) => raw.map((item) => ({ ...item, source: `codex:${file.split('/').pop().replace(/\.jsonl(\.zst)?$/, '')}` })),
    ...extra
  });
}

function total(providerStore) {
  const record = providerStore.days[OLD_DAY];
  return record ? summarizeDayRecord(OLD_DAY, record).tokens : 0;
}

test('empty scan first, then a 60-day-old log appears: its 100 tokens are added and stay 100', async () => {
  const store = normalizeStore(null).providers.codex;
  let result = await run(store, {});
  assert.equal(result.complete, true);
  assert.equal(total(store), 0);
  const files = { '/s/rollout-a.jsonl': { size: 10, mtimeMs: 1, entries: [entry(100)] } };
  result = await run(store, files);
  assert.equal(result.changed, true);
  assert.equal(total(store), 100);
  // 再刷新、再「重启」（存档读回来）都还是 100。
  result = await run(store, files);
  assert.equal(result.changed, false);
  const reloaded = normalizeStore(JSON.parse(require('../src/daily-store.js').serializeStore({ version: 2, providers: { codex: store } }))).providers.codex;
  await run(reloaded, files);
  assert.equal(total(reloaded), 100);
});

test('a file that cannot be read leaves the history pending and is read once it is fixed', async () => {
  const store = normalizeStore(null).providers.codex;
  const files = { '/archived/rollout-b.jsonl.zst': { size: 5, mtimeMs: 1, error: true } };
  let result = await run(store, files);
  assert.equal(result.complete, false);
  assert.equal(Object.keys(store.scanned).length, 0);
  files['/archived/rollout-b.jsonl.zst'] = { size: 6, mtimeMs: 2, entries: [entry(100, { sessionId: 'b' })] };
  result = await run(store, files);
  assert.equal(result.complete, true);
  assert.equal(total(store), 100);
});

test('an empty but readable file is recorded as scanned, unlike a failed one', async () => {
  const store = normalizeStore(null).providers.codex;
  const result = await run(store, { '/s/rollout-empty.jsonl': { size: 0, mtimeMs: 1, entries: [] } });
  assert.equal(result.complete, true);
  assert.equal(Object.keys(store.scanned).length, 1);
});

test('a session moved to the archive and compressed counts once', async () => {
  const store = normalizeStore(null).providers.codex;
  await run(store, { '/sessions/rollout-c.jsonl': { size: 10, mtimeMs: 1, entries: [entry(100, { sessionId: 'c' })] } });
  // 第二天窗口起点挪了，文件被移动并压缩：签名变了，会再读一遍，但来源相同，只算一次。
  await run(store, { '/archived/rollout-c.jsonl.zst': { size: 4, mtimeMs: 9, entries: [entry(100, { sessionId: 'c' })] } }, { cutoffDay: '2026-11-04' });
  assert.equal(total(store), 100);
  assert.equal(Object.keys(store.scanned).length, 1);
});

test('rescan rules: unseen → read; changed after the window moved → read; otherwise skip', () => {
  assert.equal(historyScanNeeded(undefined, '1:1', CUTOFF_DAY), true);
  assert.equal(historyScanNeeded({ g: '1:1', c: CUTOFF_DAY }, '1:1', '2026-11-10'), false);
  assert.equal(historyScanNeeded({ g: '1:1', c: CUTOFF_DAY }, '2:2', CUTOFF_DAY), false);
  assert.equal(historyScanNeeded({ g: '1:1', c: CUTOFF_DAY }, '2:2', '2026-11-10'), true);
});

test('files inside the live window are left to the live scan', async () => {
  const store = normalizeStore(null).providers.codex;
  await run(store, { '/s/rollout-new.jsonl': { size: 1, mtimeMs: 1, entries: [entry(100)] } }, { inWindow: () => true });
  assert.equal(total(store), 0);
  assert.equal(Object.keys(store.scanned).length, 0);
});

test('a rebuild clears what a re-read file recorded before, so cross-file duplicates drop out (3.0.3)', async () => {
  const { removeSource } = require('../src/daily-store.js');
  const day = new Date(2026, 6, 9, 12).getTime();
  const entry = (id, source) => ({ id, ts: day, source, sessionId: source, model: 'claude-opus-5', baseInputTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cachedInputTokens: 1000, outputTokens: 10 });
  const files = { '/a.jsonl': [entry('m1', 'claude:/a'), entry('m2', 'claude:/a')], '/b.jsonl': [entry('m1', 'claude:/b'), entry('m2', 'claude:/b')] };
  const store = { days: {}, scanned: {} };
  const options = (rebuild, seen) => ({
    cutoffDay: '2026-11-04',
    ingest: { provider: 'claude' },
    rebuild,
    stat: async () => ({ size: 1, mtimeMs: 1 }),
    read: async (file) => files[file].map((item) => ({ ...item })),
    sourceOf: (file) => `claude:${file.replace(/\.jsonl$/, '')}`,
    prepare: (raw) => raw.filter((item) => (seen.has(item.id) ? false : seen.add(item.id)))
  });
  // 3.0.2 的补扫：每个文件各自去重，b 整份是 a 的抄本，记了两遍。
  await backfillFiles(store, ['/a.jsonl'], options(false, new Set()));
  await backfillFiles(store, ['/b.jsonl'], options(false, new Set()));
  assert.equal(store.days['2026-07-09'].t, 4040);
  // 重读一遍、跨文件去重：b 那一份清掉后不再记。
  store.scanned = {};
  await backfillFiles(store, ['/a.jsonl', '/b.jsonl'], options(true, new Set()));
  assert.equal(store.days['2026-07-09'].t, 2020);
  assert.equal(Object.keys(store.days['2026-07-09'].src).length, 1);
  assert.equal(typeof removeSource, 'function');
});

test('the one-time dedupe rebuild only counts as done after a complete round (3.0.5)', async () => {
  const { settleDedupe } = require('../src/history-backfill.js');
  const day = new Date(2026, 6, 9, 12).getTime();
  const entry = (id, source) => ({ id, ts: day, source, sessionId: source, model: 'claude-opus-5', baseInputTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cachedInputTokens: 1000, outputTokens: 10 });
  // b 是 a 的整份抄本（续接出来的会话）
  const files = { '/a.jsonl': [entry('m1', 'claude:/a'), entry('m2', 'claude:/a')], '/b.jsonl': [entry('m1', 'claude:/b'), entry('m2', 'claude:/b')] };
  let failB = false;
  const options = (rebuild, seen) => ({
    cutoffDay: '2026-11-04',
    ingest: { provider: 'claude' },
    rebuild,
    stat: async () => ({ size: 1, mtimeMs: 1 }),
    read: async (file) => {
      if (file === '/b.jsonl' && failB) throw new Error('EIO');
      return files[file].map((item) => ({ ...item }));
    },
    sourceOf: (file) => `claude:${file.replace(/\.jsonl$/, '')}`,
    prepare: (raw) => raw.filter((item) => (seen.has(item.id) ? false : seen.add(item.id)))
  });
  // main.js 的做法：dedupe 没到版本就清掉进度整份重读，读完按这一轮读没读全决定算不算做完
  const round = async (store) => {
    const rebuild = store.dedupe !== 1;
    if (rebuild) store.scanned = {};
    const result = await backfillFiles(store, ['/a.jsonl', '/b.jsonl'], options(rebuild, new Set()));
    if (rebuild) settleDedupe(store, { complete: result.complete, version: 1 });
    return result;
  };
  const store = { days: {}, scanned: {} };
  // 3.0.2：两个文件各自去重，b 又算了一遍
  await backfillFiles(store, ['/a.jsonl'], options(false, new Set()));
  await backfillFiles(store, ['/b.jsonl'], options(false, new Set()));
  assert.equal(store.days['2026-07-09'].t, 4040);
  // 重读这一轮 b 读不了：还不算做完，下一轮接着整份重读
  failB = true;
  await round(store);
  assert.equal(store.dedupe, undefined);
  assert.equal(store.dedupeTries, 1);
  failB = false;
  await round(store);
  assert.equal(store.dedupe, 1);
  assert.equal(store.dedupeTries, undefined);
  assert.equal(store.days['2026-07-09'].t, 2020);
  // 一直读不全：第三轮之后不再整份重读
  const stuck = { days: {}, scanned: {} };
  assert.equal(settleDedupe(stuck, { complete: false, version: 1 }), false);
  assert.equal(settleDedupe(stuck, { complete: false, version: 1 }), false);
  assert.equal(settleDedupe(stuck, { complete: false, version: 1 }), true);
  assert.equal(stuck.dedupe, 1);
});
