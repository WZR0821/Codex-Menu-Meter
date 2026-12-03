'use strict';

// Cowork（云端）用量估算（3.0.2 起；3.0.3 起按型号拆开）。
//
// 在云端跑的 Cowork 不在本机留日志，官方用量接口只给百分比：
//   - seven_day_breakdown：本周各入口（Claude Code、对话、Cowork…）各占本周用量的百分比；
//   - limits[] 里 Fable 的周限额（精确到一位小数）和 weekly_scoped_shares 里它占周额度的比例（目前 50%）。
// 换算办法（下面的「点」= 周额度的 1%）：
//   1. Cowork 的点数 = Cowork 份额 × 周已用的精确百分比，减去本机 Cowork（虚拟机里跑的、本机有日志）折出的点数；
//   2. 等价费用：本机 Claude Code 这一周的等价 API 费用 ÷ 官方给 Claude Code 的点数 = 每点多少美元，
//      额度大体按等价费用扣（实测 12-02、12-03 两次读数和这个假设相差在 1 个点以内）；
//   3. 型号：Fable 限额折成周额度的点数，减去本机（Claude Code + 本机 Cowork）Fable 用掉的，剩下的就是云端各入口用的 Fable，
//      先算给 Cowork（3.0.5 起；以前按 Cowork 在云端各入口里的占比摊），Cowork 里不够的算 Opus（Cowork 只有这两种型号可选）；
//   4. token 数：等价费用 ÷ 本机近 30 天同一型号「每个 token 多少美元」。Fable 单价是 Opus 的两倍、
//      缓存读取占比也不同，本机实测每个 token 的费用约是 Opus 的 2.6 倍，所以必须分型号换算；
//      3.0.2 一律按 Opus 的比例换算，Fable 的 token 数会高估两三倍。
// 都是估算：第一次看到某个周期时，之前几天的 Cowork 点数会记在这一天；份额是取整后的整数，每次读数有 ±0.5% 的误差。
// 型号按周分（3.0.5）：本周的点数按本周最新一次读数的 Fable 占比整周一起分，换周时按上一周最后的占比定下来。

const COWORK_MODEL_KEY = 'glaudex:cowork-estimate';
const COWORK_FABLE_KEY = `${COWORK_MODEL_KEY}:fable`;
const COWORK_OPUS_KEY = `${COWORK_MODEL_KEY}:opus`;
const STORE_VERSION = 2;
const MIN_CALIBRATION_POINTS = 0.5;
const WINDOW_TOLERANCE_MS = 10 * 60 * 1000;
const MAX_DAYS = 800;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function positive(value) {
  const number = finite(value);
  return number !== null && number > 0 ? number : null;
}

function isCoworkKey(name) {
  return typeof name === 'string' && (name === COWORK_MODEL_KEY || name.startsWith(`${COWORK_MODEL_KEY}:`));
}

// 型号归哪一类：Fable（Mythos 是同一个型号的别名）单独一类，其余（Opus、Sonnet…）一类。
function modelClass(model) {
  return /fable|mythos/i.test(String(model || '')) ? 'fable' : 'other';
}

// 某个入口占周额度的点数：优先用份额 × 周已用的精确百分比（两位小数），没有再用接口给的整数。
function surfacePoints(breakdown, weeklyWindow, key) {
  const row = (Array.isArray(breakdown?.rows) ? breakdown.rows : []).find((item) => item?.key === key);
  if (!row) return null;
  const share = finite(row.sharePercent);
  const used = finite(weeklyWindow?.usedPrecise ?? weeklyWindow?.usedPercent);
  if (share !== null && used !== null) return Math.max(0, (share / 100) * used);
  const ofLimit = finite(row.limitPercent);
  return ofLimit === null ? null : Math.max(0, ofLimit);
}

function emptyBucket() {
  return { usd: 0, tokens: 0 };
}

function emptyPair() {
  return { fable: emptyBucket(), other: emptyBucket() };
}

/**
 * 本机日志里换算要用的几个数：
 *   code        本周 Claude Code 的等价费用和 token（按型号两类）
 *   coworkLocal 本周本机 Cowork（虚拟机）的等价费用和 token——官方把它算在 Cowork 里，要从 Cowork 的点数里扣掉
 *   mix         近 30 天两类型号各自的等价费用和 token，用来把费用折回 token
 * 没有价格的记录（costOf 返回 null）不算：它们的费用是未知的。
 */
function summarizeLocal(entries, { weekStart, weekEnd = Infinity, mixFrom = -Infinity, costOf, isLocalCowork = () => false }) {
  const out = { code: emptyPair(), coworkLocal: emptyPair(), mix: emptyPair() };
  for (const entry of entries || []) {
    const ts = Number(entry?.ts);
    if (!Number.isFinite(ts)) continue;
    const inWeek = weekStart !== null && weekStart !== undefined && ts >= weekStart && ts <= weekEnd;
    if (!inWeek && ts < mixFrom) continue;
    const cost = costOf(entry);
    if (cost === null || cost === undefined || !Number.isFinite(Number(cost))) continue;
    const tokens = Math.max(0, Number(entry.tokens) || 0);
    const kind = modelClass(entry.model);
    if (ts >= mixFrom) {
      out.mix[kind].usd += Number(cost);
      out.mix[kind].tokens += tokens;
    }
    if (inWeek) {
      const target = isLocalCowork(entry) ? out.coworkLocal : out.code;
      target[kind].usd += Number(cost);
      target[kind].tokens += tokens;
    }
  }
  return out;
}

function perToken(bucket) {
  return bucket && bucket.tokens > 0 && bucket.usd > 0 ? bucket.usd / bucket.tokens : null;
}

/**
 * 一次官方读数加上本机汇总，算出这一刻云端 Cowork 的点数、其中 Fable 的点数和换算比例。
 *
 * 未知数是两类型号「每点多少美元」和云端用了多少 Fable，已知两条等式（x、y 是 Fable、其他型号每美元扣几点）：
 *   Claude Code 的点数 = 本机 Fable 费用·x + 本机其他型号费用·y
 *   Fable 限额折成的点数 = 本机 Fable 费用（含本机 Cowork）·x + 云端的 Fable 点数
 * 少一条，所以分两种情况：
 *   - 云端全是 Fable（按 x = y 算出来的云端 Fable 已经不少于云端总点数时就是这样）：解出 x、y，
 *     同时记下 Fable 的倍数 r = x / y（本机 12-02、12-03 两次读数解出其他型号都是 13.94 美元一点，Fable 约 1.9 倍）；
 *   - 云端有一部分不是 Fable：x = r·y，r 用以前解出来的（从没解出过就按 1），云端的 Fable 先算给 Cowork，不够的部分算 Opus。
 * @param breakdown   normalizeClaudeSurfaceBreakdown 的结果
 * @param weekly      周额度窗口（usedPrecise / usedPercent、resetAt）
 * @param fable       Fable 的周限额窗口（usedPrecise / usedPercent、allowancePercent、resetAt），没有就 null
 * @param local       summarizeLocal 的结果，没有就 null
 * @param fableWeight 以前解出来的 Fable 倍数，没有就 null
 * @returns { points, fablePoints, calibration } 或 null（读数不够，这次不记）
 *
 * 3.0.5：本机日志还没扫过（local 为 null，启动后第一次读额度通常比扫日志早）时不记。以前先记点数：
 * 本机虚拟机里的 Cowork 没扣掉、本机 Claude Code 用的 Fable 也没从 Fable 限额里扣掉，点数和 Fable 占比都偏大，
 * 而存档只记「比见过的最高值多出来的部分」，之后正确的读数改不回来。
 */
function estimateSample({ breakdown, weekly, fable = null, local = null, fableWeight = null }) {
  const coworkPoints = surfacePoints(breakdown, weekly, 'cowork');
  if (coworkPoints === null || !local) return null;
  const used = finite(weekly?.usedPrecise ?? weekly?.usedPercent);
  const codePoints = surfacePoints(breakdown, weekly, 'claude_code');
  const code = local?.code || emptyPair();
  const coworkLocal = local?.coworkLocal || emptyPair();
  const codeTokens = code.fable.tokens + code.other.tokens;
  const enough = codePoints !== null && codePoints >= MIN_CALIBRATION_POINTS;
  const tokensPerPoint = enough && codeTokens > 0 ? codeTokens / codePoints : null;
  const known = positive(fableWeight);
  let weight = known ? clampWeight(known) : 1;
  let learned = null;

  // 按 x = r·y 解出 y（其他型号每美元扣几点）。
  const solveWithWeight = (r) => {
    const base = code.fable.usd * r + code.other.usd;
    return enough && base > 0 ? codePoints / base : null;
  };
  let y = solveWithWeight(weight);

  // Fable 限额要和周额度同一个周期、知道它占周额度多少，才折得成同一种点数。
  const fableUsed = finite(fable?.usedPrecise ?? fable?.usedPercent);
  const allowance = finite(fable?.allowancePercent);
  const sameCycle = !fable?.resetAt || !weekly?.resetAt || Math.abs(fable.resetAt - weekly.resetAt) < 60 * 60 * 1000;
  const fableLimitPoints = fableUsed !== null && allowance !== null && allowance > 0 && sameCycle ? (fableUsed * allowance) / 100 : null;

  let fableShare = null;
  if (fableLimitPoints !== null && used !== null && codePoints !== null) {
    // 各入口的份额是整数百分比，Claude Code 的点数（份额 × 周额度）最多差 0.5% × 周额度；
    // 云端是不是全用 Fable 要按这个误差判断。以前只留 0.05 点，周额度 40% 时误差约 0.2 点，
    // 全是 Fable 的云端也会被算成「98% Fable + 2% Opus」，图例里多出一个几乎看不见的「Cowork · Opus」（3.0.5 修）。
    const slack = 0.005 * used + 0.05;
    const localFableUsd = code.fable.usd + coworkLocal.fable.usd;
    const cloudOf = (yy, r) => {
      const localCowork = yy ? (coworkLocal.fable.usd * r + coworkLocal.other.usd) * yy : 0;
      const all = Math.max(0, used - codePoints - localCowork);
      const cloudFable = Math.max(0, fableLimitPoints - (yy ? localFableUsd * r * yy : 0));
      return { all, cloudFable };
    };
    if (y || localFableUsd === 0) {
      const { all, cloudFable } = cloudOf(y, weight);
      if (all > 0.01 && cloudFable >= all - slack) {
        // 云端全是 Fable：两条等式正好解出 x、y。本机 Fable 用得太少（不到 2 美元、折不到半点）时解出来不稳，不学。
        fableShare = 1;
        const localFablePoints = fableLimitPoints - all;
        if (code.fable.usd >= 2 && localFablePoints >= 0.5 && enough) {
          // 解 [codeF, codeO; codeF, -cwO]·[x; y] = [codePts; fableLimit - used + codePts]
          const a = code.fable.usd;
          const b = code.other.usd;
          const d = coworkLocal.other.usd;
          const rhs = fableLimitPoints - used + codePoints;
          const det = -a * d - b * a;
          if (Math.abs(det) > 1e-9) {
            const x = (codePoints * -d - b * rhs) / det;
            const yy = (a * rhs - a * codePoints) / det;
            if (x > 0 && yy > 0) {
              const r = x / yy;
              if (r >= 0.25 && r <= 8) {
                learned = clampWeight(r);
                weight = learned;
                y = yy;
              }
            }
          }
        }
      } else if (all > 0.01) {
        // 云端不全是 Fable：云端的 Fable 先算给 Cowork，够了 Cowork 就全是 Fable，剩下的才算别的云端入口（对话、claude_duet…）。
        // 以前按 Cowork 在云端各入口里的占比摊，只要有别的入口，Cowork 必然被分走一点：本机 12-03 下午 claude_duet 占 1%，
        // 云端 Fable 11.46 点、Cowork 11.47 点几乎相等，按比例却算成 96% Fable，图例里又多出一小段「Cowork · Opus」（3.0.5 修）。
        // 代价：要是别的入口用了不少 Fable、Cowork 反而用 Opus，这样会把 Cowork 的 Fable 算多。
        // 误差：Cowork 和 Claude Code 的份额各差最多 0.5% × 周额度；学到的 Fable 倍数前后会差 5% 上下（本机 12-03 先后解出 2.105、1.991），
        // 本机 Fable 折出的点数也跟着差这么多。Opus 只算超出这些误差的部分，不然读数一抖就冒出一小段「Cowork · Opus」。
        const localCowork = y ? (coworkLocal.fable.usd * weight + coworkLocal.other.usd) * y : 0;
        const coworkCloud = Math.max(0, coworkPoints - localCowork);
        const localFablePoints = y ? localFableUsd * weight * y : 0;
        const noise = 0.01 * used + 0.05 * localFablePoints + 0.05;
        if (coworkCloud > 0.01) fableShare = Math.min(1, Math.max(0, (cloudFable + noise) / coworkCloud));
      }
    }
  }

  const usdPerPoint = y ? 1 / y : null;
  const localCoworkUsd = coworkLocal.fable.usd + coworkLocal.other.usd;
  // 本机这周有虚拟机里的 Cowork、却还折不成点数（Claude Code 这周用得太少，比例不稳）：扣不掉，这次不记，等比例出来再记。
  if (!y && localCoworkUsd > 0) return null;
  const localCoworkPoints = y ? (coworkLocal.fable.usd * weight + coworkLocal.other.usd) * y : 0;
  // 本机 Cowork 的日志已经记过了，从官方的 Cowork 点数里扣掉，剩下的才是云端的。
  const points = Math.max(0, coworkPoints - localCoworkPoints);
  const fablePoints = fableShare === null ? null : points * fableShare;

  const mix = local?.mix || emptyPair();
  const fablePerToken = perToken(mix.fable);
  const otherPerToken = perToken(mix.other);
  const calibration = usdPerPoint || tokensPerPoint
    ? {
        usdPerPoint,
        // 只记真有依据的倍数（这次解出来的或以前学到的）；都没有时留空，日后学到了旧日子也能跟着改。
        fableWeight: learned || (known ? clampWeight(known) : null),
        tokensPerPoint,
        // 某一类型号近 30 天本机没用过时，借另一类的比例（会偏，但比没有强）。
        usdPerToken: fablePerToken || otherPerToken
          ? { fable: fablePerToken || otherPerToken, other: otherPerToken || fablePerToken }
          : null
      }
    : null;
  return { points, fablePoints, calibration, learnedWeight: learned };
}

function clampWeight(value) {
  return Math.min(8, Math.max(0.25, value));
}

function emptyStore() {
  // weekSplit（3.0.5）：本周的天都按本周最新的 Fable 占比分，见 recordSample。
  return { version: STORE_VERSION, window: null, weekSplit: false, seen: { total: 0, fable: null }, weight: null, latest: null, days: {} };
}

function normalizePerToken(raw) {
  const fable = positive(raw?.fable);
  const other = positive(raw?.other);
  return fable || other ? { fable: fable || other, other: other || fable } : null;
}

// 换算比例：usdPerPoint 是其他型号（Opus 等）每点多少美元，Fable 每点 = usdPerPoint ÷ fableWeight；
// usdPerToken 是两类型号每个 token 多少美元；tokensPerPoint 只在型号未定、又没有费用时兜底（3.0.2 的算法）。
function normalizeCalibration(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const weight = positive(raw.fableWeight);
  const out = {
    usdPerPoint: positive(raw.usdPerPoint),
    fableWeight: weight ? clampWeight(weight) : null,
    tokensPerPoint: positive(raw.tokensPerPoint),
    usdPerToken: normalizePerToken(raw.usdPerToken)
  };
  return out.usdPerPoint || out.tokensPerPoint ? out : null;
}

function clampShare(value) {
  const number = finite(value);
  return number === null ? null : Math.min(1, Math.max(0, number));
}

function normalizeStore(raw) {
  const store = emptyStore();
  if (!raw || typeof raw !== 'object') return store;
  store.window = finite(raw.window);
  const v2 = raw.version === STORE_VERSION;
  if (v2) {
    store.weekSplit = raw.weekSplit === true;
    store.seen.total = Math.max(0, finite(raw.seen?.total) || 0);
    const seenFable = finite(raw.seen?.fable);
    store.seen.fable = seenFable === null ? null : Math.min(store.seen.total, Math.max(0, seenFable));
    const weight = positive(raw.weight);
    store.weight = weight ? clampWeight(weight) : null;
    const latest = normalizeCalibration(raw.latest);
    const share = clampShare(raw.latest?.fableShare);
    if (latest || share !== null) {
      store.latest = { ...(latest || { usdPerPoint: null, fableWeight: null, tokensPerPoint: null, usdPerToken: null }), fableShare: share };
    }
  } else {
    // 3.0.2 的存档（version 1）：没分型号。已记的点数先算作「型号未定」，
    // 下一次读到 Fable 限额时按那时的 Fable 占比分（见 estimateForDay）。
    store.seen.total = Math.max(0, finite(raw.points) || 0);
    const latest = normalizeCalibration(raw.ratio);
    if (latest) store.latest = { ...latest, fableShare: null };
  }
  for (const [day, value] of Object.entries(raw.days || {})) {
    const points = finite(value?.points);
    if (!ISO_DAY.test(day) || !(points > 0)) continue;
    const entry = { points, fable: 0, unsplit: points };
    if (v2) {
      entry.fable = Math.min(points, Math.max(0, finite(value.fable) || 0));
      entry.unsplit = Math.min(points - entry.fable, Math.max(0, finite(value.unsplit) || 0));
    }
    const calibration = normalizeCalibration(value);
    if (calibration) Object.assign(entry, calibration);
    store.days[day] = entry;
  }
  return store;
}

function close(left, right) {
  if (!left && !right) return true;
  return Boolean(left && right && Math.abs(left - right) / right <= 0.05);
}

function sameCalibration(left, right) {
  return close(left?.usdPerPoint, right?.usdPerPoint)
    && close(left?.fableWeight, right?.fableWeight)
    && close(left?.tokensPerPoint, right?.tokensPerPoint)
    && close(left?.usdPerToken?.fable, right?.usdPerToken?.fable)
    && close(left?.usdPerToken?.other, right?.usdPerToken?.other);
}

function stampCalibration(entry, calibration) {
  entry.usdPerPoint = calibration?.usdPerPoint || null;
  entry.fableWeight = calibration?.fableWeight || null;
  entry.tokensPerPoint = calibration?.tokensPerPoint || null;
  entry.usdPerToken = calibration?.usdPerToken || null;
}

/**
 * 记一次读数。返回 { changed: 存档要不要写, daysChanged: 某天的估算变了没有（要重画 Token 活动） }。
 * @param store normalizeStore 的结果（就地修改）
 * @param sample.windowStart 本周周期的开始时间（毫秒）
 * @param sample.points 云端 Cowork 占周额度的点数（estimateSample 的 points）
 * @param sample.fablePoints 其中 Fable 的点数，不知道就 null
 * @param sample.day 读数所在的本地日期
 * @param sample.calibration estimateSample 的 calibration（可为 null）
 * @param sample.learnedWeight 这次解出来的 Fable 倍数（可为 null），存下来给以后型号混用的周用
 */
function recordSample(store, { windowStart, points, fablePoints = null, day, calibration = null, learnedWeight = null }) {
  const value = finite(points);
  if (value === null || !ISO_DAY.test(String(day || ''))) return { changed: false, daysChanged: false };
  let changed = false;
  let daysChanged = false;
  const window = finite(windowStart);
  // 接口每次给的周期开始时间小数秒都不一样（…800998、…800763），相差 10 分钟以内算同一周。
  const sameWindow = window !== null && store.window !== null && Math.abs(window - store.window) < WINDOW_TOLERANCE_MS;
  if (window !== null && !sameWindow) {
    // 新的一周：上一周的点数按它最后的 Fable 占比定下来，再从 0 算起（第一次看到这个周期时，之前的点数也算在今天）。
    if (store.window !== null && freezeWeek(store)) daysChanged = true;
    store.window = window;
    store.seen = { total: 0, fable: 0 };
    store.weekSplit = true;
    changed = true;
  } else if (window !== null && !store.weekSplit) {
    // 3.0.3、3.0.4 按天记型号：某次读数的 Fable 点数低于见过的最高值（取整、倍数抖动），那次的涨幅就整段记成 Opus，改不回来。
    // 升级后把本周的天改回型号未定，统一按本周最新的占比分。
    const from = localDay(store.window);
    for (const [day, entry] of Object.entries(store.days)) {
      if (day < from || entry.unsplit === entry.points) continue;
      entry.fable = 0;
      entry.unsplit = entry.points;
      daysChanged = true;
    }
    store.weekSplit = true;
    changed = true;
  }
  const learned = positive(learnedWeight);
  if (learned && !close(store.weight, learned)) {
    store.weight = clampWeight(learned);
    changed = true;
  }
  const fableNow = finite(fablePoints) === null ? null : Math.min(Math.max(0, value), Math.max(0, Number(fablePoints)));
  const shareNow = fableNow !== null && value > 0 ? fableNow / value : null;
  const nextCalibration = normalizeCalibration(calibration);
  if (nextCalibration || shareNow !== null) {
    const before = store.latest;
    const next = {
      ...(nextCalibration || {
        usdPerPoint: before?.usdPerPoint || null,
        fableWeight: before?.fableWeight || null,
        tokensPerPoint: before?.tokensPerPoint || null,
        usdPerToken: before?.usdPerToken || null
      }),
      fableShare: shareNow !== null ? shareNow : before?.fableShare ?? null
    };
    store.latest = next;
    // 3.0.5：份额变了 0.5% 就存（以前 2%：本机存着的 98.1% 改成 100% 时存不下来，重启后又是 98.1%）。
    const shareMoved = Math.abs((before?.fableShare ?? -1) - (next.fableShare ?? -1)) > 0.005;
    if (!before || !sameCalibration(before, next) || shareMoved) {
      changed = true;
      // 型号未定的点数按最新的 Fable 占比分、没记比例的天按最新的比例算：这些天要跟着重画。
      const affected = Object.values(store.days).some((entry) => entry.unsplit > 0 || !(entry.usdPerPoint || entry.tokensPerPoint));
      if (affected) daysChanged = true;
    }
    // 今天还在累计：今天这一项跟着用最新的比例（差 5% 以内不算变）。
    const todayEntry = store.days[day];
    if (todayEntry && nextCalibration && !sameCalibration(todayEntry, next)) {
      stampCalibration(todayEntry, next);
      changed = true;
      daysChanged = true;
    }
  }
  // 份额和百分比都是取整后的数，读数会上下抖；只记比见过的最高值多出来的部分。
  // 型号（3.0.5 起）：本周的涨幅一律先记作型号未定，按本周最新的 Fable 占比分（estimateForDay），一周结束才定下来（freezeWeek）。
  // 官方的数都是整周累计的，按周分比按每次涨幅分稳：单次读数抖一下，下一次就改回来。
  if (fableNow !== null) store.seen.fable = Math.min(value, Math.max(store.seen.fable || 0, fableNow));
  const delta = value - store.seen.total;
  if (delta > 0.005) {
    const entry = store.days[day] || { points: 0, fable: 0, unsplit: 0 };
    entry.unsplit = round3(entry.unsplit + delta);
    entry.points = round3(entry.points + delta);
    if (store.latest && (store.latest.usdPerPoint || store.latest.tokensPerPoint)) stampCalibration(entry, store.latest);
    store.days[day] = entry;
    store.seen.total = value;
    changed = true;
    daysChanged = true;
  }
  const days = Object.keys(store.days).sort();
  for (const old of days.slice(0, Math.max(0, days.length - MAX_DAYS))) {
    delete store.days[old];
    changed = true;
  }
  return { changed, daysChanged };
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function localDay(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// 一周结束：这一周型号未定的点数按这一周最后读到的 Fable 占比分好、定下来。
function freezeWeek(store) {
  const share = finite(store.latest?.fableShare);
  if (share === null) return false;
  let frozen = false;
  for (const entry of Object.values(store.days)) {
    if (!(entry.unsplit > 0)) continue;
    entry.fable = round3(Math.min(entry.points, entry.fable + entry.unsplit * share));
    entry.unsplit = 0;
    frozen = true;
  }
  return frozen;
}

/**
 * 某一天的估算：{ points, tokens, costUsd, parts: [{ key, points, tokens, costUsd }] }。
 * 换算比例用当天记下的（没有就用最新的）；型号未定的点数按最新的 Fable 占比分，一直不知道就单列一段「型号未定」。
 */
function estimateForDay(store, day) {
  const entry = store?.days?.[day];
  if (!entry || !(entry.points > 0)) return null;
  const latest = store.latest || {};
  const usdPerPoint = entry.usdPerPoint || latest.usdPerPoint || null;
  const weight = entry.fableWeight || latest.fableWeight || store.weight || 1;
  const tokensPerPoint = entry.tokensPerPoint || latest.tokensPerPoint || null;
  const usdPerToken = entry.usdPerToken || latest.usdPerToken || null;
  const share = finite(latest.fableShare);
  const unsplit = Math.max(0, Number(entry.unsplit) || 0);
  const fablePoints = Math.max(0, Number(entry.fable) || 0) + (share !== null ? unsplit * share : 0);
  const unknownPoints = share !== null ? 0 : unsplit;
  const opusPoints = Math.max(0, entry.points - fablePoints - unknownPoints);
  const parts = [
    { key: COWORK_FABLE_KEY, points: fablePoints, usd: usdPerPoint ? usdPerPoint / weight : null, rate: usdPerToken?.fable },
    { key: COWORK_OPUS_KEY, points: opusPoints, usd: usdPerPoint, rate: usdPerToken?.other },
    // 型号未定：费用按其他型号的比例，token 按本机 Claude Code 这一周的整体比例（3.0.2 的算法）。
    { key: COWORK_MODEL_KEY, points: unknownPoints, usd: usdPerPoint, rate: null }
  ]
    .filter((part) => part.points > 0.0005)
    .map((part) => {
      const costUsd = part.usd ? part.points * part.usd : null;
      let tokens = 0;
      if (costUsd !== null && part.rate) tokens = Math.round(costUsd / part.rate);
      else if (tokensPerPoint) tokens = Math.round(part.points * tokensPerPoint);
      return { key: part.key, points: round3(part.points), tokens, costUsd };
    });
  const costs = parts.map((part) => part.costUsd).filter((cost) => cost !== null);
  return {
    points: entry.points,
    tokens: parts.reduce((sum, part) => sum + part.tokens, 0),
    costUsd: costs.length ? costs.reduce((sum, cost) => sum + cost, 0) : null,
    parts
  };
}

// 把估算并进一份日汇总（Token 活动的 days 或存档的 history.days 里的一项）。
function applyToDay(input, estimate) {
  if (!estimate || !(estimate.tokens > 0)) return input;
  // 已经并过一次的（同一份数据再并一次）先把上次的减掉，免得翻倍。
  const previous = input.coworkEstimate;
  const day = previous ? {
    ...input,
    value: Math.max(0, (Number(input.value) || 0) - (Number(previous.value) || 0)),
    tokens: Math.max(0, (Number(input.tokens) || 0) - (Number(previous.tokens) || 0)),
    costUsd: (Number(input.costUsd) || 0) - (Number(previous.costUsd) || 0),
    ...(Number.isFinite(Number(input.costUsdHigh)) ? { costUsdHigh: Number(input.costUsdHigh) - (Number(previous.costUsd) || 0) } : {})
  } : input;
  const ratio = day.tokens > 0 && Number(day.value) > 0 ? Number(day.value) / day.tokens : 1;
  const models = (Array.isArray(day.models) ? day.models : []).filter((model) => !isCoworkKey(model?.model));
  const parts = (estimate.parts || []).filter((part) => part.tokens > 0);
  for (const part of parts) {
    models.push({ model: part.key, value: part.tokens, costUsd: part.costUsd, estimated: true });
  }
  models.sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0));
  const costUsd = estimate.costUsd || 0;
  return {
    ...day,
    value: Math.round((Number(day.value) || 0) + estimate.tokens * ratio),
    tokens: (Number(day.tokens) || 0) + estimate.tokens,
    costUsd: (Number(day.costUsd) || 0) + costUsd,
    ...(Number.isFinite(Number(day.costUsdHigh)) ? { costUsdHigh: Number(day.costUsdHigh) + costUsd } : {}),
    models,
    coworkEstimate: {
      tokens: estimate.tokens,
      value: Math.round(estimate.tokens * ratio),
      points: Math.round(estimate.points * 100) / 100,
      costUsd,
      parts: parts.map((part) => ({ key: part.key, points: Math.round(part.points * 100) / 100, tokens: part.tokens }))
    }
  };
}

function emptyDay(day) {
  return {
    day,
    value: 0,
    tokens: 0,
    ioTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    costUsd: 0,
    unpricedTokens: 0,
    unpricedModels: [],
    threads: 0,
    models: [],
    projects: [],
    hours: new Array(24).fill(0)
  };
}

// 并进一份日汇总列表：已有的天叠上去，没有本机用量、只有 Cowork 的天补一项。只管 [fromDay, toDay) 里的天。
function mergeIntoDays(days, store, { fromDay = '0000-00-00', toDay = '9999-99-99' } = {}) {
  const list = Array.isArray(days) ? days : [];
  const byDay = new Map(list.map((item) => [item.day, item]));
  for (const day of Object.keys(store?.days || {})) {
    if (day < fromDay || day >= toDay || byDay.has(day)) continue;
    if (!(estimateForDay(store, day)?.tokens > 0)) continue;
    byDay.set(day, emptyDay(day));
  }
  return [...byDay.values()]
    .map((item) => (item.day >= fromDay && item.day < toDay ? applyToDay(item, estimateForDay(store, item.day)) : item))
    .sort((a, b) => a.day.localeCompare(b.day));
}

module.exports = {
  COWORK_FABLE_KEY,
  COWORK_MODEL_KEY,
  COWORK_OPUS_KEY,
  applyToDay,
  emptyStore,
  estimateForDay,
  estimateSample,
  isCoworkKey,
  mergeIntoDays,
  modelClass,
  normalizeStore,
  recordSample,
  summarizeLocal,
  surfacePoints
};
