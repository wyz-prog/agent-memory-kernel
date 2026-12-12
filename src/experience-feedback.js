// 策略经验的结果回流（2026-12-06 B 期）——把「注入」从只写不读的观测，改成能自判对错的闭环。
//
// 为什么要有这一层（实测）：
//   inject-stats.jsonl 记录了 500 轮注入，命中率 32%，但**没有任何一处代码读过它**。
//   经验被注入后到底有没有用，系统不知道，也没法自己判自己错——
//   所以这套东西只能叫「记录」，叫不了「进化」。
//
// 做法：每轮唤醒时，拿**上一轮注入过的经验**跟**这一轮对方说的话**对一次，
// 只判三件事（全是纯本地计算，零模型调用、零 token）：
//   ① bad    显式否定：对方说「别这样 / 又来了 / 不对」这类；
//   ② repeat 同一场景族又出现了：说明这条经验确实对得上场景，值得强化；
//   ③ silent 注入后隔了几轮都没再碰上：不算错，但不能算对。
//
// 边界：
//   · 只在「上一轮真注入过」时才判——没注入就不产生信号，避免误记沉默；
//   · 一条经验同一轮只记一次，不刷量；
//   · 写盘有界（默认 2000 行），失败静默降级，绝不影响发消息。

import fs from 'node:fs';
import path from 'node:path';

export const FEEDBACK_DEFAULTS = Object.freeze({
  enabled: true,
  // 显式否定：只收「明确表示这次不对/别这样」的说法。
  // 宁可少判：把「为啥啊」这种追问当否定，会把好经验判死。
  // 2026-12-11 晚（面板数据修正）：删掉「尴尬」——它描述的是感受（"好尴尬啊刚才"），
  // 不是拒绝「刚才那个做法」。线上 11 次 bad 里 2 次由它误触（18%）。
  negationPatterns: [
    '别这样', '别这么', '又来了', '别再说', '不是这样', '不对', '说错了',
    '别闹', '别整这套', '不喜欢你这么说', '换个说法', '别学我'
  ],
  // 否定的"就近上下文"窗口（字符）。2026-12-12：线上 11 条 bad 全是「群里有人说了个否定词」
  // 就判整轮注入错，跟注入的条目半点关系没有（实测 '又来了' 6 次、'不对' 3 次）。
  // 改成只在"否定词周围这一段话和注入场景说的是同一件事"时才计 bad——
  // 度量的是"这条经验被同题材否定"，不是"群里今天有人说了一句不对"。
  negationWindow: 14,
  negationMinSim: 0.15,
  // 同一场景族的判定线：和 recall 的 minSim 同源思路，但这里判的是「这轮又碰上了」
  sameSceneSim: 0.35,
  // 隔几轮还没再碰上就算 silent（不惩罚，只记账）
  silentRounds: 3,
  maxRows: 2000,
  statsKeep: 500
});

export function resolveFeedbackConfig(cfg) {
  const raw = cfg?.experience?.feedback;
  if (raw === false) return { ...FEEDBACK_DEFAULTS, enabled: false };
  const r = raw && typeof raw === 'object' ? raw : {};
  const num = (v, d, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
  };
  return {
    enabled: r.enabled !== false,
    negationPatterns: Array.isArray(r.negationPatterns) && r.negationPatterns.length
      ? r.negationPatterns.map((s) => String(s)).filter(Boolean)
      : FEEDBACK_DEFAULTS.negationPatterns,
    sameSceneSim: num(r.sameSceneSim, FEEDBACK_DEFAULTS.sameSceneSim, 0, 1),
    negationWindow: num(r.negationWindow, FEEDBACK_DEFAULTS.negationWindow, 0, 200),
    negationMinSim: num(r.negationMinSim, FEEDBACK_DEFAULTS.negationMinSim, 0, 1),
    silentRounds: num(r.silentRounds, FEEDBACK_DEFAULTS.silentRounds, 1, 50),
    maxRows: num(r.maxRows, FEEDBACK_DEFAULTS.maxRows, 100, 20000),
    statsKeep: num(r.statsKeep, FEEDBACK_DEFAULTS.statsKeep, 50, 5000)
  };
}

export function usagePath(stateDir) {
  return path.join(stateDir, 'experience', 'usage.jsonl');
}

function bigrams(text) {
  const s = String(text || '').toLowerCase().replace(/[\s\p{P}]+/gu, '');
  const out = new Set();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  if (s.length === 1) out.add(s);
  return out;
}

function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const g of a) if (b.has(g)) hit++;
  return hit / a.size;
}

/**
 * 判这一轮产生了什么信号。纯函数，不读盘、不写盘。
 *
 * @param {object} p
 * @param {{ids:string[],scenes:string[]}|null} p.injected 上一轮注入过的经验
 * @param {string} p.text        这一轮对方说的话（最近几条拼起来）
 * @param {number} [p.roundsSince] 距上次注入隔了几轮唤醒
 * @param {object} [p.ecfg]
 * @returns {{signal:'bad'|'repeat'|'silent'|null, reason:string, attribution:string, sim:number, ids:string[]}}
 */
export function judgeTurn({ injected = null, text = '', roundsSince = 0, ecfg = FEEDBACK_DEFAULTS } = {}) {
  const none = { signal: null, reason: '', attribution: 'none', sim: 0, ids: [] };
  if (!injected || !Array.isArray(injected.ids) || !injected.ids.length) return none;

  const ids = injected.ids.slice();
  const raw = String(text || '').replace(/\s+/g, ' ').trim();

  // ① 显式否定：优先级最高——对方明确说这次不对，就别再犹豫是不是巧合。
  // 归因 retrieval：话本身没错，是"这时候不该端出这条"（CHIME 的 credit attribution）。
  // 2026-12-12 收紧：否定词必须落在"和注入场景同题"的就近上下文里才算数。
  // 否则群里任何人随口一句「不对」「又来了」都会把上一轮注入记成判错，
  // 面板上那条 22.9% 的判错率就是这么来的（11 条 bad 里没有一条和注入条目同题）。
  if (raw) {
    const win = Math.max(0, Number(ecfg.negationWindow) || 0);
    const need = Number.isFinite(Number(ecfg.negationMinSim)) ? Number(ecfg.negationMinSim) : 0;
    const scenes = Array.isArray(injected.scenes) ? injected.scenes.map((s) => bigrams(s)) : [];
    let loose = null;
    for (const p of ecfg.negationPatterns || []) {
      if (!p) continue;
      const at = raw.indexOf(p);
      if (at < 0) continue;
      // 窗口按"这一段话"取：否定词前后各 win 字，够判它是在说哪件事。
      const ctx = raw.slice(Math.max(0, at - win), Math.min(raw.length, at + p.length + win));
      const ctxB = bigrams(ctx);
      let best = 0;
      for (const sc of scenes) {
        const s = overlap(ctxB, sc);
        if (s > best) best = s;
      }
      if (best >= need) {
        return { signal: 'bad', strict: true, reason: `negation:${p}@scene${best.toFixed(2)}`, attribution: 'retrieval', sim: best, ids };
      }
      // 不同题：仍然记 bad，但标 strict:false（旧口径）。为什么不干脆丢掉——
      // 「别这样」「又来了」确实有可能是冲宿主来的，只是单看文字分不清；
      // 丢掉就等于我们假装没人不满过。所以留着留痕，但**不算进判错率**（见 metrics）。
      if (!loose) loose = { p, best };
    }
    if (loose) {
      return { signal: 'bad', strict: false, reason: `negation:${loose.p}@loose`, attribution: 'retrieval', sim: loose.best, ids };
    }
  }

  // ② 同一场景族又出现：这条经验对上了场景，值得强化。
  // 归因 strategy：场景确实复现了，说明"这种做法"是可复用的（下一步进验证池）。
  if (raw && Array.isArray(injected.scenes) && injected.scenes.length) {
    const q = bigrams(raw);
    let best = 0;
    for (const sc of injected.scenes) {
      const s = overlap(q, bigrams(sc));
      if (s > best) best = s;
    }
    if (best >= (Number(ecfg.sameSceneSim) || FEEDBACK_DEFAULTS.sameSceneSim)) {
      return { signal: 'repeat', reason: `scene-sim:${best.toFixed(2)}`, attribution: 'strategy', sim: best, ids };
    }
  }

  // ③ 隔了几轮还没再碰上：不算错，但不能算对。归因 none（不赖经验，也不给它记功）。
  if (Number(roundsSince) >= (Number(ecfg.silentRounds) || FEEDBACK_DEFAULTS.silentRounds)) {
    return { signal: 'silent', reason: `silent:${roundsSince}轮`, attribution: 'none', sim: 0, ids };
  }

  return none;
}

/** 追加一行使用信号（有界）。失败静默——观测不该影响主流程。 */
export function recordUsage(stateDir, entry = {}, { ecfg = FEEDBACK_DEFAULTS } = {}) {
  if (ecfg.enabled === false) return { ok: false, reason: 'off' };
  const ids = Array.isArray(entry.ids) ? entry.ids.filter(Boolean) : [];
  const signal = entry.signal;
  if (!ids.length || !signal) return { ok: false, reason: 'thin' };
  try {
    const file = usagePath(stateDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = {
      at: Number(entry.at) || Date.now(),
      key: String(entry.key || ''),
      ids,
      signal: String(signal),
      // 严格与否：只有 strict=true 的 bad 才进判错率（2026-12-12 口径修正）。
      strict: entry.strict !== false,
      // CHIME 的 credit attribution：好的坏的先归到哪一环，不许笼统记"这次不行"。
      attribution: String(entry.attribution || 'none'),
      sim: Number(entry.sim) || 0,
      reason: String(entry.reason || '').slice(0, 120)
    };
    fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    const max = Math.max(100, Number(ecfg.maxRows) || FEEDBACK_DEFAULTS.maxRows);
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length > max) {
      fs.writeFileSync(file, lines.slice(-max).join('\n') + '\n', 'utf8');
    }
    return { ok: true, row };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

export function readUsage(stateDir, { limit = 2000 } = {}) {
  let rows = [];
  try {
    const lines = fs.readFileSync(usagePath(stateDir), 'utf8').split('\n').filter(Boolean);
    rows = lines
      .slice(-Math.max(1, Number(limit) || 2000))
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return { count: 0, bad: 0, repeat: 0, silent: 0, byId: {} };
  }
  const out = { count: rows.length, bad: 0, repeat: 0, silent: 0, byId: {} };
  for (const r of rows) {
    if (r.signal === 'bad') out.bad++;
    else if (r.signal === 'repeat') out.repeat++;
    else if (r.signal === 'silent') out.silent++;
    for (const id of Array.isArray(r.ids) ? r.ids : []) {
      const cur = out.byId[id] || { bad: 0, repeat: 0, silent: 0 };
      if (r.signal === 'bad') cur.bad++;
      else if (r.signal === 'repeat') cur.repeat++;
      else if (r.signal === 'silent') cur.silent++;
      out.byId[id] = cur;
    }
  }
  return out;
}

/** 单条经验的分值：repeat 加分、bad 扣分、silent 不加不减。给后面 D 期回流用。 */
export function scoreOfId(stats, id) {
  const s = stats?.byId?.[id];
  if (!s) return 0;
  return s.repeat - s.bad;
}
