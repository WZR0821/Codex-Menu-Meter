// Token 活动「近 7 天」直方图的纯计算（1.1.0）：每个模型配什么色、每天每段多高、型号怎么写；3.0.0 起 30 天格子的深浅分档也在这里。
// 桌面面板（src/renderer.js）和手机页（src/mobile/mobile.js）共用这一份，测试在 test/token-week.test.js。
(function (global, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (global) global.CMM_TOKEN_WEEK = api;
})(typeof window !== 'undefined' ? window : null, function () {
  const WEEK_DAYS = 7;
  // 3.0.0 起每个型号单独一色，不再把用量少的并成「其他」。各家最强的型号用这一家的代表色
  // （GPT 蓝、Claude 橙、Google 绿，和平台切换的主题色一致）；其余型号按用量从高到低
  // 依次取 PALETTE_SIZE 个区分色（避开这三种代表色），型号再多就循环。
  const PALETTE_SIZE = 8;
  // 兼容旧调用：以前只给前三个型号单独配色。现在不再截断，这个常数只留作导出。
  const SERIES_LIMIT = Infinity;

  function modelTokens(model) {
    return Math.max(0, Number(model?.value ?? model?.tokens ?? model?.weighted ?? 0) || 0);
  }

  // 型号属于哪一家：决定能不能用这一家的代表色。gpt-oss 也算 OpenAI（在 Antigravity 里会用到）。
  function modelFamily(value) {
    const raw = String(value || '').toLowerCase();
    if (/^claude-/.test(raw)) return 'claude';
    if (/^(gpt-|o\d|codex-)/.test(raw)) return 'gpt';
    if (/^gemini-/.test(raw)) return 'google';
    return null;
  }

  // 同一家里谁更强：先比档位，再比版本号。档位按各家官方的定位排：
  //   Claude：Fable/Mythos > Opus > Sonnet > Haiku；
  //   GPT：Astra > Sol > Terra > Luna，没写档位的（gpt-6.2、-codex 等）放在 Sol 和 Terra 之间，gpt-oss 最低；
  //   Gemini：按 Antigravity 型号列表的顺序 Neon > Carbon > Argon > Hydrogen > Flash。
  const CLAUDE_TIERS = { fable: 6, mythos: 6, opus: 5, sonnet: 4, haiku: 3 };
  const GPT_TIERS = { astra: 6, sol: 5, terra: 3, luna: 2 };
  const GEMINI_TIERS = { neon: 6, carbon: 5, argon: 4, pro: 4, hydrogen: 3, flash: 2, lite: 1 };

  function versionScore(text) {
    const parts = String(text || '').split(/[.-]/).map((part) => Number(part)).filter((part) => Number.isFinite(part));
    return (parts[0] || 0) * 100 + Math.min(99, parts[1] || 0);
  }

  function modelStrength(value) {
    const raw = String(value || '').toLowerCase().replace(/-(\d{8})$/, '');
    let match = raw.match(/^claude-([a-z]+)-(\d+(?:-\d+)*)/);
    if (match) return (CLAUDE_TIERS[match[1]] || 2) * 10_000 + versionScore(match[2]);
    if (/^gpt-oss/.test(raw)) return 10_000;
    match = raw.match(/^gpt-(\d+(?:\.\d+)*)(?:-([a-z]+))?/);
    if (match) return (GPT_TIERS[match[2]] || 4) * 10_000 + versionScore(match[1]);
    match = raw.match(/^gemini-(\d+(?:\.\d+)*)(?:-([a-z]+))?/);
    if (match) return (GEMINI_TIERS[match[2]] || 2) * 10_000 + versionScore(match[1]);
    return 0;
  }

  // 配色跟着模型走：按整个范围的合计排名一次性分号，同一张图、图例和提示用同一套编号，
  // 不会因为某一天的排名变化而换色。slot 是 'gpt' / 'claude' / 'google'（各家最强型号）或 'p1'…'p8'。
  // 没记型号的用量（day.tokens 比各模型之和多出的部分，以及型号写成 '?' 的）单独一个灰色 'other'，图例写「未知型号」。
  function weekSeries(days) {
    const totals = new Map();
    let unattributed = 0;
    for (const day of days || []) {
      let attributed = 0;
      for (const model of day?.models || []) {
        const name = String(model?.model || '');
        const value = modelTokens(model);
        attributed += value;
        if (name && name !== '?' && value > 0) totals.set(name, (totals.get(name) || 0) + value);
        else if (value > 0) unattributed += value;
      }
      unattributed += Math.max(0, Number(day?.tokens || 0) - attributed);
    }
    const ranked = [...totals.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
    const named = ranked.map(([name]) => name);
    const strongest = new Map();
    for (const name of named) {
      const family = modelFamily(name);
      if (!family) continue;
      const current = strongest.get(family);
      // 一样强时用量多的优先（named 已按用量排好，只在严格更强时替换）。
      if (!current || modelStrength(name) > modelStrength(current)) strongest.set(family, name);
    }
    const slots = new Map();
    let next = 0;
    for (const name of named) {
      const family = modelFamily(name);
      if (family && strongest.get(family) === name) {
        slots.set(name, family);
      } else {
        slots.set(name, `p${(next % PALETTE_SIZE) + 1}`);
        next += 1;
      }
    }
    return { named, slots, hasOther: unattributed > 0 };
  }

  // 一天的柱子从下往上按整个范围的用量排名叠，没记型号的灰色一段放最上面；用量为 0 的段不画。
  function weekSegments(day, series) {
    const values = new Map();
    let attributed = 0;
    for (const model of day?.models || []) {
      const value = modelTokens(model);
      attributed += value;
      const slot = series.slots.get(String(model?.model || '')) || 'other';
      values.set(slot, (values.get(slot) || 0) + value);
    }
    const rest = Math.max(0, Number(day?.tokens || 0) - attributed);
    if (rest > 0) values.set('other', (values.get('other') || 0) + rest);
    return [...series.named.map((name) => series.slots.get(name)), 'other']
      .map((slot) => ({ slot, value: values.get(slot) || 0 }))
      .filter((segment) => segment.value > 0);
  }

  // 柱高按 7 天里最高的一天折成百分比；有用量的天至少 4%，免得小数值看不见。
  function barHeights(rows) {
    const max = Math.max(1, ...rows.map((row) => row.total));
    return rows.map((row) => (row.total > 0 ? Math.max(4, (row.total / max) * 100) : 0));
  }

  // 30 天格子的深浅（3.0.0 起）：按这段时间里有用量的天排名分五档，每档大约五分之一，
  // 用量最多的那天一定是最深一档。以前按「占最高那天的比例」分档，一两天特别忙时其余大多挤在最浅一档，看不出差别。
  // 用量一样的天档位一样。values 里 0 或无效值是没用量的天，返回 0。
  function heatLevels(values) {
    const numbers = (values || []).map((value) => Math.max(0, Number(value) || 0));
    const active = numbers.filter((value) => value > 0).sort((left, right) => left - right);
    if (!active.length) return numbers.map(() => 0);
    const span = Math.max(1, active.length - 1);
    return numbers.map((value) => {
      if (!(value > 0)) return 0;
      if (active.length === 1) return 5;
      let below = 0;
      while (below < active.length && active[below] < value) below += 1;
      return 1 + Math.min(4, Math.floor((below / span) * 5));
    });
  }

  // 型号写法和雷达页一致：gpt-6.2-sol → GPT-6.2 Sol，claude-opus-5-5 → Opus 5.5。
  function formatModelName(value) {
    const raw = String(value || '').replace(/-(\d{8})$/, '');
    const claudeMatch = raw.match(/^claude-([a-z]+)-(\d+(?:-\d+)*)(?:-(?:high|medium|low|max|xhigh|thinking))?$/i);
    if (claudeMatch) {
      const family = claudeMatch[1];
      const version = claudeMatch[2].split('-').join('.');
      return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${version}`;
    }
    const gptMatch = raw.match(/^gpt-(\d+(?:\.\d+)*)(?:-(.+))?$/i);
    if (gptMatch) {
      const suffix = gptMatch[2]
        ? ` ${gptMatch[2].split('-').filter(Boolean).map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`).join(' ')}`
        : '';
      return `GPT-${gptMatch[1]}${suffix}`;
    }
    if (/^gpt-oss(?:[-_].+)?$/i.test(raw)) {
      const rest = raw.slice(7).replace(/^[-_]+/, '').toUpperCase();
      return rest ? `GPT-OSS ${rest}` : 'GPT-OSS';
    }
    if (/^gpt-/i.test(raw)) return raw.replace(/^gpt/i, 'GPT');
    // Antigravity（2.1.0）：gemini-4-hydrogen → Gemini 4 Hydrogen，gemini-3.8-flash → Gemini 3.8 Flash。
    const geminiMatch = raw.match(/^gemini-(\d+(?:\.\d+)*)(?:-(.+))?$/i);
    if (geminiMatch) {
      const suffix = geminiMatch[2]
        ? ` ${geminiMatch[2].split('-').filter(Boolean).map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`).join(' ')}`
        : '';
      return `Gemini ${geminiMatch[1]}${suffix}`;
    }
    return raw.replace(/^claude-/i, '');
  }

  return {
    WEEK_DAYS,
    SERIES_LIMIT,
    PALETTE_SIZE,
    modelTokens,
    modelFamily,
    modelStrength,
    weekSeries,
    heatLevels,
    weekSegments,
    barHeights,
    formatModelName
  };
});
