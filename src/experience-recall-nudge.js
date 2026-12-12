// 主动查询提示（2026-12-11 晚）——把「主动查询率 0」这件事从"宿主不想查"变成"有场合就提一句"。
//
// 为什么现在才做：
//   面板首跑（500 轮真实账本）显示 `再查一遍` **0 次**。查了原因，不是工具挂了——
//   `socialV2.tools.learn` 默认开着；是宿主从来没有被提示过"这种时候可以现查"。
//   写入侧早就有硬机制（auto-reflect 自动复盘落库），读取侧只有"自动注入"一条路：
//   注不进来就整段空白，宿主只能凭上下文硬答。
//
// 这个模块只做一件事：当①本轮一条经验都没注入、②对方的话里出现"翻旧账"的线索
// （上次/之前/还记得/答应过/老规矩/那回…）时，给一句提示，让宿主自己决定查不查。
//
// 边界（宁可漏提，不可吵人）：
//   · 命中过经验就一定不提——自动注入已经给了宿主东西，再让宿主查属于重复劳动；
//   · 每会话冷却 30 分钟、全天 24 次上限，掷骰默认 1.0（想更安静就调 prob）；
//   · 提示只占一行，≤60 字，进提示词的"经验层"位置，不额外开新段；
//   · 每次判定记一行 recall-nudge.jsonl（有界），面板据此算"提了之后宿主真去查了吗"。

import fs from 'node:fs';
import path from 'node:path';

export const RECALL_NUDGE_DEFAULTS = Object.freeze({
  enabled: true,
  // "翻旧账"线索：只收指向**过去说过的话/约定过的事**的词，不收"刚才/现在"这类当下指代。
  cues: ['上次', '上回', '之前', '以前', '那次', '那回', '还记得', '记不记得', '答应过', '说过', '老规矩', '照旧', '跟上次一样'],
  minGapMs: 30 * 60 * 1000,
  maxPerDay: 24,
  prob: 1,
  statsKeep: 500
});

export function resolveRecallNudgeConfig(cfg) {
  const raw = cfg?.experience?.recallNudge;
  if (raw === false) return { ...RECALL_NUDGE_DEFAULTS, enabled: false };
  const r = raw && typeof raw === 'object' ? raw : {};
  const num = (v, d, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
  };
  return {
    enabled: r.enabled !== false,
    cues: Array.isArray(r.cues) && r.cues.length ? r.cues.map((s) => String(s)).filter(Boolean) : RECALL_NUDGE_DEFAULTS.cues,
    minGapMs: num(r.minGapMs, RECALL_NUDGE_DEFAULTS.minGapMs, 60_000, 24 * 3600_000),
    maxPerDay: num(r.maxPerDay, RECALL_NUDGE_DEFAULTS.maxPerDay, 0, 500),
    prob: num(r.prob, RECALL_NUDGE_DEFAULTS.prob, 0, 1),
    statsKeep: num(r.statsKeep, RECALL_NUDGE_DEFAULTS.statsKeep, 50, 5000)
  };
}

const lastAtByKey = new Map();
let dayKey = '';
let dayCount = 0;

/** 单测用：清空节流状态。 */
export function resetRecallNudgeState() {
  lastAtByKey.clear();
  dayKey = '';
  dayCount = 0;
}

export function readNudgeStats(stateDir, { limit = 500 } = {}) {
  try {
    return fs.readFileSync(path.join(stateDir, 'experience', 'recall-nudge.jsonl'), 'utf8')
      .split(/\r?\n/).filter(Boolean).slice(-Math.max(1, limit))
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function record(stateDir, row, keep) {
  try {
    const file = path.join(stateDir, 'experience', 'recall-nudge.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    const max = Math.max(50, Number(keep) || RECALL_NUDGE_DEFAULTS.statsKeep);
    if (lines.length > max) fs.writeFileSync(file, lines.slice(-max).join('\n') + '\n', 'utf8');
  } catch { /* 观测失败不影响提示 */ }
}

/** 命中哪条线索（返回线索词，没有就空串）。 */
export function detectCue(text, cues = RECALL_NUDGE_DEFAULTS.cues) {
  const s = String(text || '');
  if (!s.trim()) return '';
  for (const c of cues) if (c && s.includes(c)) return c;
  return '';
}

/**
 * 这一轮要不要提"可以现查一句"。纯判定 + 记账，返回要注入的文本（不提就是空串）。
 *
 * @param {object} p
 * @param {string} p.stateDir
 * @param {string} p.key       会话 key
 * @param {string} p.recent    对方最近说的话（拼好的）
 * @param {number} p.hits      本轮自动注入命中了几条（>0 就不提）
 * @param {object} [p.cfg]     config.json 全文
 * @param {number} [p.at]
 */
export function recallNudge({ stateDir, key = '', recent = '', hits = 0, cfg = null, at = Date.now(), log = () => {} } = {}) {
  const nc = resolveRecallNudgeConfig(cfg);
  if (!nc.enabled || !stateDir) return '';
  if (Number(hits) > 0) return ''; // 已经注入了东西，再让宿主查是重复劳动
  const cue = detectCue(recent, nc.cues);
  if (!cue) return '';

  // 2026-12-12：被挡掉的也要留一行（fired:false）。上线一天账本 0 行，面板只能说
  // "宿主一次没查"，却答不出"到底该查的场合出现过没有"——没有分母，0 次就没法判。
  const suppress = (why) => {
    record(stateDir, { at, key, cue, fired: false, why }, nc.statsKeep);
    return '';
  };

  const prev = Number(lastAtByKey.get(key) || 0);
  if (prev && at - prev < nc.minGapMs) return suppress('gap');
  const d = new Date(at).toISOString().slice(0, 10);
  if (d !== dayKey) { dayKey = d; dayCount = 0; }
  if (dayCount >= nc.maxPerDay) return suppress('day');
  if (Math.random() >= nc.prob) return suppress('prob');

  lastAtByKey.set(key, at);
  dayCount += 1;
  record(stateDir, { at, key, cue, fired: true }, nc.statsKeep);
  log(`[recall-nudge] ${key} 提到「${cue}」，本轮没有注入经验，提示宿主可以现查`);
  // 措辞只给"什么时候可以查 + 怎么调"，不教宿主查什么（那是宿主自己的判断）。
  return `（想不起来就直接查：这类「${cue}」的事，可以用 再查一遍 按当时那句话查一句，别硬编。）\n\n`;
}