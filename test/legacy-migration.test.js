const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMigrator, MARKER_NAME } = require('../src/legacy-migration.js');
const { normalizeStore, ingestEntries, serializeStore } = require('../src/daily-store.js');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glaudex-migrate-'));
  return {
    root,
    legacy: path.join(root, 'codex-menu-meter'),
    target: path.join(root, 'glaudex'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true })
  };
}

function write(dir, name, value) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
}

function read(dir, name) {
  return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
}

function dailyFile(days) {
  const store = normalizeStore(null);
  for (const [day, tokens, source] of days) {
    ingestEntries(store.providers.codex, [{
      ts: new Date(`${day}T12:00:00`).getTime(), model: 'gpt-6-sol', source, sessionId: source,
      baseInputTokens: tokens, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cachedInputTokens: 0, outputTokens: 0
    }], { provider: 'codex' });
  }
  return serializeStore(store);
}

function totalTokens(dir) {
  const store = normalizeStore(read(dir, 'token-daily.json'));
  return Object.values(store.providers.codex.days).reduce((sum, day) => sum + day.t, 0);
}

function migratedBackups(box) {
  return fs.readdirSync(box.root).filter((name) => name.startsWith('codex-menu-meter.migrated-'));
}

test('history-only legacy folder is migrated (3.0.1 skipped it)', () => {
  const box = sandbox();
  try {
    write(box.legacy, 'token-daily.json', dailyFile([['2026-10-01', 100, 'r1']]));
    write(box.legacy, 'usage-history.json', { codex: [{ t: 1, five: 1, week: 2 }] });
    fs.mkdirSync(box.target, { recursive: true });
    const result = createMigrator().migrate({ targetDir: box.target, legacyDir: box.legacy });
    assert.equal(result.status, 'done');
    assert.deepEqual(result.moved.sort(), ['token-daily.json', 'usage-history.json']);
    assert.equal(totalTokens(box.target), 100);
    assert.equal(fs.existsSync(box.legacy), false);
    assert.equal(migratedBackups(box).length, 1);
    assert.equal(read(box.target, MARKER_NAME).state, 'done');
    // 再启动：没有旧目录了，什么都不做。
    assert.equal(createMigrator().migrate({ targetDir: box.target, legacyDir: box.legacy }).status, 'none');
  } finally {
    box.cleanup();
  }
});

test('a migration interrupted at every step finishes on the next two launches', () => {
  const steps = ['stage:settings.json', 'stage:token-daily.json', 'commit:settings.json', 'commit:token-daily.json', 'commit:usage-history.json', 'finish'];
  for (const step of steps) {
    const box = sandbox();
    try {
      write(box.legacy, 'settings.json', { language: 'ja-JP', cloudSyncAccountId: 'acct_legacy_1234567890ab', cloudSyncEnabled: true, cloudSyncServerUrl: 'https://sync.example' });
      write(box.legacy, 'token-daily.json', dailyFile([['2026-10-01', 100, 'r1'], ['2026-10-02', 50, 'r2']]));
      write(box.legacy, 'usage-history.json', { codex: [{ t: 1 }, { t: 2 }] });
      fs.mkdirSync(box.target, { recursive: true });
      const fail = (name) => () => { if (name === step) throw new Error(`injected ${step}`); };
      const hooks = {
        beforeStage: (item) => fail(`stage:${item}`)(),
        beforeCommit: (item) => fail(`commit:${item}`)(),
        beforeFinish: () => fail('finish')()
      };
      assert.throws(() => createMigrator({ hooks }).migrate({ targetDir: box.target, legacyDir: box.legacy }), /injected/);
      // 第一次重启完成迁移，第二次重启什么都不做；两次之后数据都一样。
      const first = createMigrator().migrate({ targetDir: box.target, legacyDir: box.legacy });
      assert.equal(first.status, 'done', step);
      const second = createMigrator().migrate({ targetDir: box.target, legacyDir: box.legacy });
      assert.equal(second.status, 'none', step);
      assert.equal(read(box.target, 'settings.json').language, 'ja-JP', step);
      assert.equal(read(box.target, 'settings.json').cloudSyncAccountId, 'acct_legacy_1234567890ab', step);
      assert.equal(totalTokens(box.target), 150, step);
      assert.equal(read(box.target, 'usage-history.json').codex.length, 2, step);
      assert.equal(fs.existsSync(path.join(box.target, '.legacy-migration-staging')), false, step);
      assert.equal(migratedBackups(box).length, 1, step);
    } finally {
      box.cleanup();
    }
  }
});

test('when both folders have data: settings stay, pairing is filled in, history merges without doubling', () => {
  const box = sandbox();
  try {
    write(box.legacy, 'settings.json', { language: 'en-US', cloudSyncAccountId: 'acct_legacy_1234567890ab', cloudSyncEnabled: true, cloudSyncServerUrl: 'https://sync.example' });
    write(box.legacy, 'token-daily.json', dailyFile([['2026-10-01', 100, 'r1'], ['2026-09-30', 40, 'r0']]));
    write(box.legacy, 'usage-history.json', { codex: [{ t: 1 }, { t: 2 }], claude: [{ t: 5 }] });
    write(box.legacy, 'model-colors.json', { legacy: true });
    write(box.target, 'settings.json', { language: 'zh-CN', mobileAccessToken: 'token_target_123456789012345' });
    write(box.target, 'token-daily.json', dailyFile([['2026-10-01', 100, 'r1'], ['2026-10-03', 60, 'r3']]));
    write(box.target, 'usage-history.json', { codex: [{ t: 2 }, { t: 3 }] });
    write(box.target, 'model-colors.json', { target: true });
    const result = createMigrator().migrate({ targetDir: box.target, legacyDir: box.legacy });
    assert.equal(result.status, 'done');
    const settings = read(box.target, 'settings.json');
    assert.equal(settings.language, 'zh-CN');
    assert.equal(settings.mobileAccessToken, 'token_target_123456789012345');
    assert.equal(settings.cloudSyncAccountId, 'acct_legacy_1234567890ab');
    assert.equal(settings.cloudSyncServerUrl, 'https://sync.example');
    // r1 两边都有，只算一次：100 + 40 + 60。
    assert.equal(totalTokens(box.target), 200);
    assert.deepEqual(read(box.target, 'usage-history.json').codex.map((item) => item.t), [1, 2, 3]);
    assert.deepEqual(read(box.target, 'usage-history.json').claude.map((item) => item.t), [5]);
    assert.deepEqual(read(box.target, 'model-colors.json'), { target: true });
    // 合并前的新目录文件留了一份，旧目录整个改名留着。
    assert.ok(result.backupDir && fs.existsSync(path.join(result.backupDir, 'settings.json')));
    assert.equal(read(result.backupDir, 'settings.json').language, 'zh-CN');
    assert.equal(read(path.join(box.root, migratedBackups(box)[0]), 'settings.json').language, 'en-US');
  } finally {
    box.cleanup();
  }
});

test('while the old app is still running the migration is only registered as pending', () => {
  const box = sandbox();
  try {
    write(box.legacy, 'settings.json', { language: 'ja-JP' });
    write(box.legacy, 'token-daily.json', dailyFile([['2026-10-01', 100, 'r1']]));
    fs.mkdirSync(box.target, { recursive: true });
    let running = true;
    const migrator = createMigrator();
    const pending = migrator.migrate({ targetDir: box.target, legacyDir: box.legacy, isLegacyRunning: () => running });
    assert.equal(pending.status, 'pending');
    assert.equal(read(box.target, MARKER_NAME).state, 'pending');
    assert.equal(fs.existsSync(path.join(box.target, 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(box.legacy, 'settings.json')), true);
    running = false;
    assert.equal(migrator.migrate({ targetDir: box.target, legacyDir: box.legacy, isLegacyRunning: () => running }).status, 'done');
    assert.equal(read(box.target, 'settings.json').language, 'ja-JP');
    assert.equal(totalTokens(box.target), 100);
  } finally {
    box.cleanup();
  }
});

test('unreadable JSON on either side does not block the rest of the migration', () => {
  const box = sandbox();
  try {
    write(box.legacy, 'settings.json', '{not json');
    write(box.legacy, 'token-daily.json', dailyFile([['2026-10-01', 100, 'r1']]));
    write(box.target, 'token-daily.json', '{broken');
    const result = createMigrator().migrate({ targetDir: box.target, legacyDir: box.legacy });
    assert.equal(result.status, 'done');
    assert.deepEqual(result.skipped, ['settings.json']);
    assert.equal(totalTokens(box.target), 100);
    assert.equal(fs.readFileSync(path.join(result.backupDir, 'token-daily.json'), 'utf8'), '{broken');
  } finally {
    box.cleanup();
  }
});

test('a legacy folder with only caches is set aside, and an empty one is removed', () => {
  const box = sandbox();
  try {
    fs.mkdirSync(path.join(box.legacy, 'GPUCache'), { recursive: true });
    assert.equal(createMigrator().migrate({ targetDir: box.target, legacyDir: box.legacy }).status, 'none');
    assert.equal(fs.existsSync(box.legacy), false);
    assert.equal(migratedBackups(box).length, 1);
    fs.mkdirSync(box.legacy);
    assert.equal(createMigrator().migrate({ targetDir: box.target, legacyDir: box.legacy }).status, 'none');
    assert.equal(fs.existsSync(box.legacy), false);
  } finally {
    box.cleanup();
  }
});
