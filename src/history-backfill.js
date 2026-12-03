'use strict';

// 按来源文件补扫历史（3.0.2，修复手册第 04 项）。从 main.js 抽出来，文件读写由调用方传进来，便于单测。
// - 只补读新增、变动或上次没读成的文件；读成功的（哪怕是空文件）记下签名和当时的窗口起点；
// - 读失败的不记进度，这一轮算不完整（界面「待补全」），下一轮再试；
// - 文件已经不在了的进度记录删掉，它们的用量照留在存档里；列目录本身不完整时不删。

const { ingestEntries, removeSource, sourceKeyOf } = require('./daily-store.js');

// 一个日志文件在补扫里要不要（再）读：
// - 没读过，或上次没读成（读失败不记账）→ 读；
// - 读过、文件变了、而且统计窗口起点已经往后挪过 → 读（窗口外多出来的记录只可能在这段时间里写下，
//   比如应用关着的那些天；窗口内的由现扫负责）；
// - 其余跳过。日志只追加，窗口起点之前的部分读过一次就不会再变。
function historyScanNeeded(record, signature, cutoffDay) {
  if (!record) return true;
  return record.g !== signature && String(record.c || '') < cutoffDay;
}

function fileSignature(info) {
  return `${Number(info?.size) || 0}:${Math.round(Number(info?.mtimeMs) || 0)}`;
}

/**
 * @param providerStore 存档里这一家的数据（normalizeStore 之后的形状，带 scanned）
 * @param files 日志文件路径
 * @param options.cutoffDay 统计窗口起点（YYYY-MM-DD）
 * @param options.ingest ingestEntries 的选项（provider、fromTs）
 * @param options.listComplete 列目录有没有出错
 * @param options.stat (file) => { size, mtimeMs, ... }
 * @param options.read (file, info) => 记录数组，读不成就抛错
 * @param options.sourceOf (file) => 来源名（同一会话移动或压缩后要得到同一个名字）
 * @param options.inWindow (file, info) => 整个文件都在统计窗口内（交给现扫）时为 true
 * @param options.prepare (raw, file, info) => 真正要记进存档的记录
 * @param options.tick 每读一个文件后让一下事件循环
 * @param options.rebuild 为真时，读到的文件先把它以前记下的用量整份拿掉再记（3.0.3：跨文件去重的一次性重读；
 *                        日志只追加不删改，同一个文件的这一份就是它的全部）
 * @returns {{ complete: boolean, changed: boolean, progressed: boolean }}
 */
async function backfillFiles(providerStore, files, options) {
  const {
    cutoffDay,
    ingest,
    listComplete = true,
    stat,
    read,
    sourceOf,
    inWindow = () => false,
    prepare = (raw) => raw,
    tick = null,
    rebuild = false
  } = options;
  if (!providerStore.scanned || typeof providerStore.scanned !== 'object') providerStore.scanned = {};
  let complete = listComplete;
  let changed = false;
  let progressed = false;
  const liveKeys = new Set();
  for (const file of files) {
    const key = sourceKeyOf(sourceOf(file));
    liveKeys.add(key);
    try {
      const info = await stat(file);
      if (!inWindow(file, info)) {
        const signature = fileSignature(info);
        if (historyScanNeeded(providerStore.scanned[key], signature, cutoffDay)) {
          const entries = prepare(await read(file, info), file, info);
          if (rebuild && removeSource(providerStore, key, ingest?.provider ?? null)) changed = true;
          if (ingestEntries(providerStore, entries, ingest)) changed = true;
          providerStore.scanned[key] = { g: signature, c: cutoffDay };
          progressed = true;
        }
      }
    } catch {
      complete = false;
    }
    if (tick) await tick();
  }
  if (complete) {
    for (const key of Object.keys(providerStore.scanned)) {
      if (!liveKeys.has(key)) {
        delete providerStore.scanned[key];
        progressed = true;
      }
    }
  }
  return { complete, changed, progressed };
}

// Claude 历史跨文件去重的一次性重读（3.0.3）做完没有（3.0.5）：整轮都读成了才算。
// 有文件没读成时它以前记的那份没清掉；下一轮只单独补读它也去不了重（它抄的那些文件已经读过、会跳过，没有可对照的消息 id），
// 所以下一轮还得整份重读。连着 maxTries 轮都读不全（比如某个文件一直读不了）就算了，免得每一轮都整份重读。
function settleDedupe(providerStore, { complete, version, maxTries = 3 }) {
  const tries = (Number(providerStore.dedupeTries) || 0) + 1;
  if (complete || tries >= maxTries) {
    providerStore.dedupe = version;
    delete providerStore.dedupeTries;
    return true;
  }
  providerStore.dedupeTries = tries;
  return false;
}

module.exports = {
  backfillFiles,
  settleDedupe,
  fileSignature,
  historyScanNeeded
};
