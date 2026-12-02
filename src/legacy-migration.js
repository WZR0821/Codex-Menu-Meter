// 改名迁移（3.0.0 起 Codex Menu Meter → Glaudex，数据目录 codex-menu-meter → glaudex）。
// 3.0.2 按修复手册第 03 项重写：3.0.1 只在旧目录有 settings.json、新目录没有 settings.json 时才搬，
// 逐项 rename 到一半出错（设置搬过去了、存档没搬）后，下一次启动看到新目录已有设置就不再搬，旧存档留在原处；
// 只有历史、没有设置的旧目录也会被跳过。
//
// 现在的做法：
// 1. 旧目录里有清单上的任何一项（设置、每日存档、额度采样……）就迁移，不看新目录有没有设置。
// 2. 旧版还开着（占着旧目录）：只登记「待迁移」，等它退出后再做（下次启动，或运行中发现它退出后重启一次）。
// 3. 先把清单上的项复制到新目录里的暂存文件夹并校验（JSON 能解析、大小一致），再逐项提交，
//    每提交一项就把进度写进新目录的 .legacy-migration.json；中途断掉，下次从没提交的那项接着做。
// 4. 新目录里已经有同名项时按各自的规则合并：设置以新目录为准、只补上新目录缺的配对标识；
//    每日存档按「同一天同一来源取大」合并；额度采样按时间合并去重；其余（缓存、配色表等）以新目录为准。
//    被合并覆盖前的新目录文件先复制一份到 legacy-migration-backup-<时间>/。
// 5. 全部提交后，旧目录整个改名为 codex-menu-meter.migrated-<时间> 留作备份（不删）。
// 只有本模块和测试用到；主进程在 app ready 之前同步调用。
const nodeFs = require('fs');
const nodePath = require('path');
const dailyStore = require('./daily-store');

const MARKER_NAME = '.legacy-migration.json';
const STAGING_NAME = '.legacy-migration-staging';
const DATA_ITEMS = [
  'settings.json',
  'token-daily.json',
  'usage-history.json',
  'model-colors.json',
  'alert-state.json',
  'model-prices.json',
  'radar-cache.json',
  'codex-archive-cache.json',
  'touchbar-state.json',
  'Local Storage'
];
// 配对和访问相关的设置：新目录缺的时候从旧目录补上（钥匙串里的密钥两边共用，服务名没改）。
const PAIRING_FIELDS = ['cloudSyncAccountId', 'cloudSyncServerUrl', 'cloudSyncEnabled'];

function timestamp(now) {
  const date = new Date(now);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function createMigrator({ fs = nodeFs, path = nodePath, now = () => Date.now(), hooks = {} } = {}) {
  function exists(file) {
    try {
      fs.lstatSync(file);
      return true;
    } catch {
      return false;
    }
  }

  function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  function writeAtomic(file, contents, mode = 0o600) {
    const temp = `${file}.${process.pid}-migrate.tmp`;
    fs.writeFileSync(temp, contents, { encoding: 'utf8', mode });
    fs.renameSync(temp, file);
  }

  function readMarker(targetDir) {
    try {
      const marker = readJson(path.join(targetDir, MARKER_NAME));
      return marker && typeof marker === 'object' ? marker : null;
    } catch {
      return null;
    }
  }

  function writeMarker(targetDir, marker) {
    fs.mkdirSync(targetDir, { recursive: true });
    writeAtomic(path.join(targetDir, MARKER_NAME), `${JSON.stringify(marker, null, 2)}\n`);
  }

  // 复制一项到暂存并校验。目录（Local Storage）整个复制、比文件数和总大小。
  function stageItem(legacyDir, stagingDir, item) {
    const from = path.join(legacyDir, item);
    const to = path.join(stagingDir, item);
    fs.cpSync(from, to, { recursive: true, force: true, errorOnExist: false, dereference: false });
    const summarize = (root) => {
      const stat = fs.statSync(root);
      if (!stat.isDirectory()) return { files: 1, bytes: stat.size };
      let files = 0;
      let bytes = 0;
      for (const name of fs.readdirSync(root)) {
        const child = summarize(path.join(root, name));
        files += child.files;
        bytes += child.bytes;
      }
      return { files, bytes };
    };
    const a = summarize(from);
    const b = summarize(to);
    if (a.files !== b.files || a.bytes !== b.bytes) throw new Error(`staged copy of ${item} does not match`);
    if (!item.endsWith('.json')) return true;
    try {
      readJson(to);
      return true;
    } catch {
      // 旧目录里这一项本来就读不懂：不搬，它跟着旧目录一起留在备份里。
      fs.rmSync(to, { force: true });
      return false;
    }
  }

  function readableJson(file) {
    try {
      readJson(file);
      return true;
    } catch {
      return false;
    }
  }

  function backupTargetItem(targetDir, backupDir, item) {
    const from = path.join(targetDir, item);
    if (!exists(from)) return;
    fs.mkdirSync(backupDir, { recursive: true });
    const to = path.join(backupDir, item);
    if (exists(to)) return;
    fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: false });
  }

  function mergeSettings(targetFile, stagedFile) {
    const target = readJson(targetFile);
    const legacy = readJson(stagedFile);
    let changed = false;
    if (!target.cloudSyncAccountId && legacy.cloudSyncAccountId) {
      for (const field of PAIRING_FIELDS) {
        if (legacy[field] !== undefined) {
          target[field] = legacy[field];
          changed = true;
        }
      }
    }
    if (changed) writeAtomic(targetFile, `${JSON.stringify(target, null, 2)}\n`);
    return changed;
  }

  function mergeDailyStores(targetFile, stagedFile) {
    const target = dailyStore.normalizeStore(readJson(targetFile));
    const legacy = dailyStore.normalizeStore(readJson(stagedFile));
    dailyStore.mergeStores(target, legacy);
    writeAtomic(targetFile, dailyStore.serializeStore(target), 0o644);
    return true;
  }

  function mergeUsageHistory(targetFile, stagedFile) {
    const target = readJson(targetFile);
    const legacy = readJson(stagedFile);
    if (!target || typeof target !== 'object' || !legacy || typeof legacy !== 'object') return false;
    let changed = false;
    for (const [provider, list] of Object.entries(legacy)) {
      if (!Array.isArray(list)) continue;
      const current = Array.isArray(target[provider]) ? target[provider] : [];
      const seen = new Set(current.map((sample) => Number(sample?.t)));
      const added = list.filter((sample) => Number.isFinite(Number(sample?.t)) && !seen.has(Number(sample.t)));
      if (!added.length) continue;
      target[provider] = [...current, ...added].sort((a, b) => Number(a.t) - Number(b.t));
      changed = true;
    }
    if (changed) writeAtomic(targetFile, JSON.stringify(target), 0o644);
    return changed;
  }

  // 新目录已经有这一项时怎么合并；返回 true 表示改了新目录里的文件。
  function resolveConflict(item, targetFile, stagedFile) {
    if (item === 'settings.json') return mergeSettings(targetFile, stagedFile);
    if (item === 'token-daily.json') return mergeDailyStores(targetFile, stagedFile);
    if (item === 'usage-history.json') return mergeUsageHistory(targetFile, stagedFile);
    return false;
  }

  function migrate({ targetDir, legacyDir, isLegacyRunning = () => false }) {
    if (path.resolve(targetDir) === path.resolve(legacyDir)) return { status: 'none' };
    if (!exists(legacyDir)) return { status: 'none' };
    const items = DATA_ITEMS.filter((item) => exists(path.join(legacyDir, item)));
    const stamp = timestamp(now());
    if (!items.length) {
      // 旧目录里没有要搬的数据（只有缓存或空的）：空的删掉，否则改名留着。
      if (fs.readdirSync(legacyDir).length === 0) fs.rmdirSync(legacyDir);
      else fs.renameSync(legacyDir, `${legacyDir}.migrated-${stamp}`);
      return { status: 'none' };
    }
    if (isLegacyRunning(legacyDir)) {
      const marker = readMarker(targetDir);
      if (marker?.state !== 'pending') {
        writeMarker(targetDir, { ...(marker || {}), state: 'pending', reason: 'legacy-running', pendingSince: now() });
      }
      return { status: 'pending', items };
    }

    const previous = readMarker(targetDir);
    const resuming = previous?.state === 'migrating';
    const marker = {
      version: 1,
      state: 'migrating',
      startedAt: resuming ? previous.startedAt : now(),
      backupDir: resuming && previous.backupDir ? previous.backupDir : path.join(targetDir, `legacy-migration-backup-${stamp}`),
      committed: resuming && previous.committed && typeof previous.committed === 'object' ? previous.committed : {}
    };
    writeMarker(targetDir, marker);

    const stagingDir = path.join(targetDir, STAGING_NAME);
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    const moved = [];
    const merged = [];
    const skipped = [];
    for (const item of items) {
      if (marker.committed[item]) continue;
      hooks.beforeStage?.(item);
      if (!stageItem(legacyDir, stagingDir, item)) {
        marker.committed[item] = 'skipped-unreadable';
        skipped.push(item);
      }
    }
    writeMarker(targetDir, marker);
    for (const item of items) {
      if (marker.committed[item]) continue;
      hooks.beforeCommit?.(item);
      const targetFile = path.join(targetDir, item);
      const stagedFile = path.join(stagingDir, item);
      // 新目录里的同名 JSON 读不懂：先备份，再用旧目录的那份。
      const targetUnreadable = item.endsWith('.json') && exists(targetFile) && !readableJson(targetFile);
      if (targetUnreadable) backupTargetItem(targetDir, marker.backupDir, item);
      if (!exists(targetFile) || targetUnreadable) {
        fs.renameSync(stagedFile, targetFile);
        moved.push(item);
        marker.committed[item] = targetUnreadable ? 'replaced-unreadable' : 'moved';
      } else {
        backupTargetItem(targetDir, marker.backupDir, item);
        const changed = resolveConflict(item, targetFile, stagedFile);
        if (changed) merged.push(item);
        marker.committed[item] = changed ? 'merged' : 'kept-target';
      }
      writeMarker(targetDir, marker);
      hooks.afterCommit?.(item);
    }

    hooks.beforeFinish?.();
    const legacyBackup = `${legacyDir}.migrated-${stamp}`;
    fs.renameSync(legacyDir, legacyBackup);
    fs.rmSync(stagingDir, { recursive: true, force: true });
    writeMarker(targetDir, {
      ...marker,
      state: 'done',
      completedAt: now(),
      legacyBackup
    });
    return { status: 'done', items, moved, merged, skipped, legacyBackup, backupDir: exists(marker.backupDir) ? marker.backupDir : null };
  }

  return { migrate, readMarker };
}

module.exports = { createMigrator, DATA_ITEMS, MARKER_NAME };
