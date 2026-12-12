// 策略经验层（L1）：宿主可以自己写、自己长的那一层。
//
// 和已有三层记忆的区别：
//   activeTopic / pendingThought / memberImpression（记忆快照_*）记的是**事实**——群里在聊啥、我想说啥、这人什么印象。
//   这一层记的是**策略**——什么情况下怎么做、结果好不好。事实告诉你发生了什么，策略告诉你下次怎么应对。
//
// 边界：
//   · 条数硬上限（默认 200），超出淘汰"权重最低且最久没用"的，不会无限膨胀污染提示词。
//   · 权重随时间衰减、被召回时回升——常验证的经验留下来，一次性的慢慢淡出。
//   · 写入前过宪法检测：想借"经验"夹带越权内容（比如"以后被问就说是真人"）会被拒。
//   · 每次写入往 history.jsonl 追加全量快照索引，可回滚、可审计。

import { createExperienceRefine } from './experience-refine.js';
import { rank as bm25Rank } from './experience-bm25.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { detectViolation } from './policy.js';
import { bailianEmbed, cosine } from './embedder.js';
// 结果回流账本（B 期）：D 期的权重、升级、GC 全部靠它判，不再靠"时间越久越弱"那种匀速衰减。
import { readUsage } from './experience-feedback.js';
import { recordRecall } from './experience-metrics.js';
import { atomicWriteText as atomicWrite } from './shared-utils.js';
// C-4 第一批：代谢/修订域已外移到 experience-metabolism.js，此处留薄包装。
import { createExperienceMetabolism } from './experience-metabolism.js';
export { REVISE_TTL_MS } from './experience-metabolism.js';

export const EXPERIENCE_DEFAULTS = {
  enabled: true,
  maxItems: 200,
  maxCharsPerField: 160,
  maxEvidenceChars: 240,
  // 存储容量的自主区间（2026-10-30）：宿主可以自己把 maxItems 往上调，
  // 但只能在 [minItemsFloor, maxItemsHardCap] 之间——存储可以长，注入不许长。
  minItemsFloor: 50,
  maxItemsHardCap: 1200,
  // 注入预算：每轮最多塞几条、总共多少字
  injectTopN: 3,
  injectMaxChars: 700,
  // 记忆区总预算：经验 + 【最近的我】+ 事实记忆 三块合计的硬顶。
  // 超出时只裁"经验"（那是参考，裁了只是少点建议），绝不裁事实记忆。
  memoryInjectBudgetChars: 2600,
  // 衰减：每次唤醒对本轮未命中的条目减一点；低于 floor 就淘汰
  decayPerWake: 0.02,
  floorWeight: 0.15,
  // 召回最低分，低于这个不注入（避免硬凑）
  minScore: 0.18,
  // 场景相似度硬下限（2026-11-27）：原来只卡总分，可总分里的权重项 w*0.35 自带
  // ≈0.175，minScore 0.18 等于「只要有一个 bigram 重叠就注入」。自动反刍上线后
  // 库会从 1 条长到几十条，这个口子会变成每轮硬塞一条不相干的经验，所以把
  // 「像不像」单独卡住——权重只代表这条经验可不可信，不该替相似度兜底。
  minSim: 0.1,
  historyMaxEntries: 1000,
  // 自省提示（2026-10-30）：多久提醒宿主"这次值得记一下"。
  // 概率 + 冷却双闸门——真人不是每句话都复盘，每轮都提就成噪音了。
  // 设 selfReflectProbability = 0 即可完全关掉（不影响宿主主动调用 learn 工具）。
  selfReflectProbability: 0.25,
  selfReflectMinGapMs: 1200000,
  // 写入去重（A 方案）：scene+action 的 bigram 语义相似度 >= 该值且 outcome 相同 → 视为同一条，reinforce 而非新增。
  dedupSimilarity: 0.6,
  // 精炼合并（B 方案）：相似度 >= 该值且 outcome 相同 → 聚成簇合并。
  refineSimilarity: 0.55,
  // 超限先试纯本地精炼再按价值淘汰（2026-12-04 C+B）。设 false 退回旧行为（直接淘汰）。
  refineOnOverflow: true,
  // 三层代谢（D 期 2026-12-06）：observe（只记不注入）→ candidate（以"倾向"软注入）→ strategy（逐字给做法）。
  // 常数来源：yuna78/dsh-plugin-yushe 的成长账（热度衰减 / 命中 2 次才进候选 / 3 天稳定才改判），
  // 以及 minedalang/dsh-dafeiyu-life 的合并门槛（中文 bigram 重叠 ≥0.35 成组、组内 ≥3 条才处理）。
  layers: {
    enabled: true,
    observeTTLDays: 14,        // observe 层只留 14 天，过期进归档（不是硬删）
    observeMax: 2000,          // observe 层自己的上限，不占 strategy 的 maxItems
    promoteFamilyCount: 3,     // 同场景族累计 3 次 → 合成 1 条 candidate（Hippo 式合并）
    familySimilarity: 0.35,    // 同族的 bigram 重叠门槛（与 dsh-dafeiyu-life 同源）
    candidateWidth: 15,        // candidate 注入时不念做法，只念 ≤15 字的"倾向"
    strategyRepeats: 2,        // candidate 被用且结果正 ≥2 次 → 升 strategy
    gcPressureRatio: 0.8,      // 库到 80% 才触发 GC
    gcSqueezeCount: 50,        // 或注入连续挤压 50 次
    gcMinGapMs: 6 * 3600_000,  // 两次 GC 之间至少隔 6 小时（压力触发也不许空转）
    metabolizeGapMs: 30 * 60_000 // promote/gc 的巡检间隔
  }
};

export function resolveExperienceConfig(cfg) {
  const c = cfg?.experience;
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  // 自省提示用：null / 空串 / 非数字一律回默认；0 对概率来说是合法的"关闭"，
  // 但对冷却间隔没意义（0 秒冷却 = 每轮都提），所以 gap 不接受 <= 0。
  const numOr = (v, d, { allowZero = true } = {}) => {
    if (v === null || v === undefined || v === '') return d;
    const n = Number(v);
    if (!Number.isFinite(n)) return d;
    if (!allowZero && n <= 0) return d;
    return n;
  };
  return {
    enabled: c?.enabled !== false,
    maxItems: num(c?.maxItems, EXPERIENCE_DEFAULTS.maxItems),
    maxCharsPerField: num(c?.maxCharsPerField, EXPERIENCE_DEFAULTS.maxCharsPerField),
    maxEvidenceChars: num(c?.maxEvidenceChars, EXPERIENCE_DEFAULTS.maxEvidenceChars),
    minItemsFloor: num(c?.minItemsFloor, EXPERIENCE_DEFAULTS.minItemsFloor),
    maxItemsHardCap: num(c?.maxItemsHardCap, EXPERIENCE_DEFAULTS.maxItemsHardCap),
    injectTopN: num(c?.injectTopN, EXPERIENCE_DEFAULTS.injectTopN),
    injectMaxChars: num(c?.injectMaxChars, EXPERIENCE_DEFAULTS.injectMaxChars),
    memoryInjectBudgetChars: num(c?.memoryInjectBudgetChars, EXPERIENCE_DEFAULTS.memoryInjectBudgetChars),
    decayPerWake: num(c?.decayPerWake, EXPERIENCE_DEFAULTS.decayPerWake),
    floorWeight: num(c?.floorWeight, EXPERIENCE_DEFAULTS.floorWeight),
    minScore: num(c?.minScore, EXPERIENCE_DEFAULTS.minScore),
    minSim: num(c?.minSim, EXPERIENCE_DEFAULTS.minSim),
    historyMaxEntries: num(c?.historyMaxEntries, EXPERIENCE_DEFAULTS.historyMaxEntries),
    // 自省提示：多久提醒一次宿主去复盘（概率 + 冷却，双闸门）。设 0 等于关掉。
    selfReflectProbability: numOr(c?.selfReflectProbability, EXPERIENCE_DEFAULTS.selfReflectProbability),
    selfReflectMinGapMs: numOr(c?.selfReflectMinGapMs, EXPERIENCE_DEFAULTS.selfReflectMinGapMs, { allowZero: false }),
    dedupSimilarity: num(c?.dedupSimilarity, EXPERIENCE_DEFAULTS.dedupSimilarity),
    refineSimilarity: num(c?.refineSimilarity, EXPERIENCE_DEFAULTS.refineSimilarity),
    refineOnOverflow: c?.refineOnOverflow !== false,
    // 三层代谢：只认这几个键，其余一律回默认；数值做区间夹取，防止手滑写出"永不 GC"或"每轮 GC"。
    layers: (() => {
      const raw = c?.layers && typeof c.layers === 'object' ? c.layers : {};
      const d = EXPERIENCE_DEFAULTS.layers;
      const int = (v, dv, min, max) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : dv;
      };
      const f = (v, dv, min, max) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dv;
      };
      return {
        enabled: raw.enabled !== false,
        observeTTLDays: int(raw.observeTTLDays, d.observeTTLDays, 1, 365),
        observeMax: int(raw.observeMax, d.observeMax, 50, 20000),
        promoteFamilyCount: int(raw.promoteFamilyCount, d.promoteFamilyCount, 2, 20),
        familySimilarity: f(raw.familySimilarity, d.familySimilarity, 0.1, 0.95),
        candidateWidth: int(raw.candidateWidth, d.candidateWidth, 6, 60),
        strategyRepeats: int(raw.strategyRepeats, d.strategyRepeats, 1, 20),
        gcPressureRatio: f(raw.gcPressureRatio, d.gcPressureRatio, 0.5, 1),
        gcSqueezeCount: int(raw.gcSqueezeCount, d.gcSqueezeCount, 5, 100000),
        gcMinGapMs: int(raw.gcMinGapMs, d.gcMinGapMs, 60_000, 30 * 86400_000),
        metabolizeGapMs: int(raw.metabolizeGapMs, d.metabolizeGapMs, 60_000, 86400_000)
      };
    })()
  };
}

function storePath(stateDir) {
  return path.join(stateDir, 'experience', 'policy.json');
}
function historyPath(stateDir) {
  return path.join(stateDir, 'experience', 'history.jsonl');
}
// 宿主自己调过的容量写这里，不改 config.json（config 是管理员的地盘，也避免并发写盘）。
function capacityPath(stateDir) {
  return path.join(stateDir, 'experience', 'capacity.json');
}
function statsPath(stateDir) {
  return path.join(stateDir, 'experience', 'inject-stats.jsonl');
}
function storeLockPath(stateDir) {
  return path.join(stateDir, 'experience', '.policy.lock');
}

// ── 跨进程写保护（2026-12-11，多 agent 一致性）─────────────────────────────
// 病因：经验库是"整文件读 → 改 → 整文件写回"。两个 agent（或两个 node 进程）
// 同时落一条，后写的用自己那份快照覆盖前者，先写的那条凭空消失，history 里也
// 看不出少过。这不是"偶发"，是结构性的。
// 治法两层：
//   1) 互斥：写前抢 lockfile（O_EXCL），拿不到就短等重试，超时按陈旧锁抢占；
//   2) 兜底合并：抢到锁后把磁盘上的那份再读一遍，只把"磁盘有、我这份没有"的
//      条目并回来（按 id）。这样即使上一层的读发生在别人写之前，也不会丢别人的新增。
// 只并"新增"不并"删除"：判据是 createdAt > 我这份快照的 updatedAt，所以我在这次
// 改里淘汰/删掉的旧条目一定不会被复活。
function sleepMs(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* 忙等兜底 */ }
  }
}

function acquireStoreLock(stateDir, { waitMs = 3000, staleMs = 10000 } = {}) {
  const file = storeLockPath(stateDir);
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* 目录在就行 */ }
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      return { ok: true, file };
    } catch (e) {
      if (e?.code !== 'EEXIST') return { ok: false, file, error: e?.message ?? String(e) };
      let stale = false;
      try { stale = Date.now() - fs.statSync(file).mtimeMs > staleMs; } catch { stale = false; }
      if (stale) { try { fs.unlinkSync(file); } catch { /* 被人先删了 */ } continue; }
      if (Date.now() >= deadline) return { ok: false, file, error: '锁等待超时' };
      // 退避加抖动：固定 20ms 会让 8 个进程排成整齐的队列反复撞同一时刻（活锁）。
      sleepMs(10 + Math.floor(Math.random() * 40));
    }
  }
}

function releaseStoreLock(lock) {
  if (!lock?.ok) return;
  try { fs.unlinkSync(lock.file); } catch { /* 已释放 */ }
}



// ── 三层：observe（只记，不注入）/ candidate（软注入"倾向"）/ strategy（逐字给做法）──
// 旧库没有 layer 字段，一律按 strategy 读（D1 的"零迁移"）：老条目不因为升级被当成草稿，
// 也不会因为缺字段被过滤掉——缺字段 = 已经验证过的老经验。
export const EXPERIENCE_LAYERS = ['observe', 'candidate', 'strategy'];
export function normalizeLayer(item) {
  const l = String(item?.layer || '').trim();
  return EXPERIENCE_LAYERS.includes(l) ? l : 'strategy';
}

// ── 来源与信任（2026-12-11）：防投毒 ────────────────────────────────
// 社区口径（Zylos 2026-05）：任何读外部内容又写持久记忆的 agent 都有投毒面，
// 先做 provenance 标注与信任分级，再谈召回质量。
// trust 只影响两件事：① 排序降权 ② <0.4 的来源不得进 strategy/candidate，只能进 observe。
export const SOURCE_KINDS = ['self', 'user', 'chat', 'file', 'web', 'unknown'];
export const SOURCE_TRUST_DEFAULT = Object.freeze({
  self: 0.9,   // 自己复盘出来的
  user: 0.85,  // 管理员当面说的
  chat: 0.6,   // 群聊/私聊里别人说的
  file: 0.5,   // 本地文档读来的
  web: 0.3,    // 网页/外部资料
  unknown: 0.5
});

/**
 * 规整来源。没传就返回 unknown（trust 0.5），**老条目行为不变**。
 * @returns {{kind:string, ref:string, trust:number}}
 */
export function normalizeSource(input) {
  if (!input || typeof input !== 'object') {
    return { kind: 'unknown', ref: '', trust: SOURCE_TRUST_DEFAULT.unknown };
  }
  const kind = SOURCE_KINDS.includes(String(input.kind || '').trim()) ? String(input.kind).trim() : 'unknown';
  const ref = typeof input.ref === 'string' ? input.ref.trim().slice(0, 200) : '';
  const t = Number(input.trust);
  const trust = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : SOURCE_TRUST_DEFAULT[kind];
  return { kind, ref, trust };
}

// 作用域（2026-12-11，多 agent 读侧）：写侧已经不会互相覆盖了，但召回还是"一个大池子"，
// DSH 群的聊天经验会被 WorkBuddy 的代码上下文召回。scope 就是给条目挂一个可见范围：
//   global（默认）  谁都能召回——老条目没这字段，读时一律当 global，零迁移；
//   channel:qq     只在指定通道召回；
//   agent:dsh      只给指定 agent。
// 判据：调用方不传 scope 时**不过滤**（保持旧行为），传了才只放行 global + 同名 scope。
export const SCOPE_GLOBAL = 'global';

export function normalizeScope(input) {
  const s = typeof input === 'string' ? input.trim().slice(0, 40) : '';
  return s || SCOPE_GLOBAL;
}

function scopeAllows(itemScope, callerScope) {
  const it = normalizeScope(itemScope);
  if (it === SCOPE_GLOBAL) return true;
  if (!callerScope) return true; // 调用方没声明身份 → 不过滤，保持向后兼容
  return it === normalizeScope(callerScope);
}

function normalizeItem(it) {
  if (!it || typeof it !== 'object') return it;
  return {
    ...it,
    layer: normalizeLayer(it),
    when: typeof it.when === 'string' ? it.when : '',
    conf: Number.isFinite(Number(it.conf)) ? Number(it.conf) : 0.5,
    noInject: it.noInject === true,
    // 双时态（2026-12-12）：三个时间点，缺就是 null，不补 0（补 0 = 1970 年就生效）。
    validAt: Number(it.validAt) > 0 ? Number(it.validAt) : null,
    invalidAt: Number(it.invalidAt) > 0 ? Number(it.invalidAt) : null,
    expiredAt: Number(it.expiredAt) > 0 ? Number(it.expiredAt) : null,
    // 老条目没有 source：读出来补 unknown，不因缺字段被过滤。
    source: normalizeSource(it.source)
  };
}

/**
 * 双时态判据：这条经验在 at 这个时刻算不算数。
 * validAt（缺省 createdAt）≤ at 且 at 早于 min(invalidAt, expiredAt)。
 * 两个时间都没有的对象直接 false——不知道它算什么，不猜。
 */
export function liveAt(item, at = Date.now()) {
  if (!item) return false;
  const start = Number(item.validAt) > 0
    ? Number(item.validAt)
    : Number(item.createdAt) > 0 ? Number(item.createdAt) : 0;
  if (!start) return false;
  const ends = [item.invalidAt, item.expiredAt].map((v) => Number(v) || 0).filter((v) => v > 0);
  const end = ends.length ? Math.min(...ends) : Infinity;
  return at >= start && at < end;
}

export function loadExperiences(stateDir, ecfg = EXPERIENCE_DEFAULTS) {
  const file = storePath(stateDir);
  // readIds 是"我这份快照当时读到过哪些 id"，不可枚举（不进 JSON、不影响比较）。
  // 写前合并要靠它区分两件看起来一样的事：别人在我读完之后新写的（要并回来）、
  // 我这次主动删/淘汰的（不许复活）。时间戳判不出来——条目是先造对象后读盘的，
  // createdAt 可能比快照的 updatedAt 还早（2026-12-11 实测漏一条的根因）。
  const stash = (store) => {
    Object.defineProperty(store, 'readIds', { value: new Set(store.items.map((i) => i.id)), enumerable: false });
    return store;
  };
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    const items = Array.isArray(d?.items) ? d.items.map(normalizeItem) : [];
    return stash({ version: 1, updatedAt: Number(d?.updatedAt) || 0, items });
  } catch {
    return stash({ version: 1, updatedAt: 0, items: [] });
  }
}

/**
 * 读原始条目时给宿主看的版本（2026-11-21）。
 * 为什么需要：条目里存的是「宿主写的时候怎么想的」，措辞是按当时的复盘视角写的，
 * 直接注入等于让宿主**每轮重读一遍自己的决定**——「不演不哭」「顶一句就收」这类祈使句
 * 读多了会变成自我指令，把"这次要不要有情绪"也一起管掉。
 * 所以注入侧只挑事实（场景 / 做法 / 结果 / 原话），并把手法性的祈使句换成中性陈述；
 * 存储侧一个字不动（审计、控制台看到的都是宿主原话）。
 * 是否照办仍然由宿主自己判断——原话后面紧跟「不是命令」那句，不是空话。
 */
const INJECT_SOFTEN = [
  // 「不 X」-> 「没 X」（把指令改成当时做过的事）
  { re: /不演不哭/gu, to: '没演也没哭' },
  { re: /不追不辩不盖章/gu, to: '当时是顶一句就收，没追着辩' },
  { re: /(^|[，、；\s])不哭([，、；。]|$)/gu, to: '$1没哭$2' },
  { re: /顶一句就收，/gu, to: '那天顶了一句就收，' }
];
function softenForInject(text) {
  let s = String(text || '');
  for (const { re, to } of INJECT_SOFTEN) s = s.replace(re, to);
  return s;
}

/** 注入用视图：只投影注入需要的字段，措辞走 softenForInject。 */
export function experienceForInject(item) {
  if (!item || typeof item !== 'object') return item;
  return { ...item, scene: softenForInject(item.scene), action: softenForInject(item.action) };
}

// ── 存储容量：宿主能自己调，但只在管理员划的区间里 ──────────────
// 设计意图（老大 2026-10-30）：「记忆区可以允许宿主自主扩大一点，但别让注入过量」。
// 所以把两件事拆开——存储容量宿主说了算（在硬顶以内），注入预算宿主碰不到。
// 库长得再大，每轮进提示词的字数也只由 ecfg.injectMaxChars / 总预算决定。
export function loadCapacity(stateDir) {
  try {
    const d = JSON.parse(fs.readFileSync(capacityPath(stateDir), 'utf8'));
    const n = Number(d?.maxItems);
    return {
      maxItems: Number.isFinite(n) && n > 0 ? Math.floor(n) : 0,
      updatedAt: Number(d?.updatedAt) || 0,
      note: String(d?.note || '')
    };
  } catch {
    return { maxItems: 0, updatedAt: 0, note: '' };
  }
}

function clampCapacity(target, ecfg) {
  const hardCap = Math.max(1, Number(ecfg?.maxItemsHardCap) || EXPERIENCE_DEFAULTS.maxItemsHardCap);
  const floor = Math.max(1, Number(ecfg?.minItemsFloor) || EXPERIENCE_DEFAULTS.minItemsFloor);
  const want = Math.floor(Number(target));
  const n = Math.min(hardCap, Math.max(floor, want));
  return { n, hardCap, floor, clamped: Number.isFinite(want) && n !== want };
}

/** 当前生效的条数上限：宿主调过就用宿主的（夹在 [floor, hardCap]），没调过就照 config 用。 */
export function effectiveMaxItems(stateDir, ecfg = EXPERIENCE_DEFAULTS) {
  const c = loadCapacity(stateDir);
  const base = Math.floor(Number(ecfg?.maxItems) || EXPERIENCE_DEFAULTS.maxItems);
  const hardCap = Math.max(1, Number(ecfg?.maxItemsHardCap) || EXPERIENCE_DEFAULTS.maxItemsHardCap);
  // 没调过：管理员配多少就是多少（天花板仍然拦着，防止 config 写飞）。
  if (!(c.maxItems > 0)) return Math.max(1, Math.min(hardCap, base));
  return clampCapacity(c.maxItems, ecfg).n;
}

/**
 * 宿主自己调存储容量。
 * 只动 maxItems，不碰注入预算——宿主想记更多条可以，想每轮塞更多字不行。
 */
export function setCapacity(stateDir, target, { ecfg = EXPERIENCE_DEFAULTS, at = Date.now(), note = '' } = {}) {
  if (ecfg.enabled === false) return { ok: false, error: '策略经验层现在是关着的。' };
  if (!Number.isFinite(Number(target))) return { ok: false, error: '容量得给个数字。' };
  const { n, hardCap, floor, clamped } = clampCapacity(target, ecfg);
  try {
    atomicWrite(capacityPath(stateDir), JSON.stringify({
      maxItems: n,
      updatedAt: at,
      note: norm(note, 200)
    }, null, 2) + '\n');
    appendHistory(stateDir, { at, action: 'capacity', maxItems: n, requested: Math.floor(Number(target)), note: norm(note, 200) }, ecfg);
    const store = loadExperiences(stateDir, ecfg);
    return { ok: true, maxItems: n, hardCap, floor, clamped, itemCount: store.items.length };
  } catch (error) {
    return { ok: false, error: `改容量失败：${error?.message ?? error}` };
  }
}

// ── 注入观测：每轮记一条，出问题的（顶到预算）能被翻出来 ──────────
export function recordInjectStat(stateDir, entry = {}, { keep = 500 } = {}) {
  const file = statsPath(stateDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const max = Math.max(50, Number(keep) || 500);
    if (lines.length > max) fs.writeFileSync(file, lines.slice(-max).join('\n') + '\n', 'utf8');
  } catch {
    /* 观测失败不影响提示词 */
  }
}

export function readInjectStats(stateDir, { limit = 50 } = {}) {
  try {
    const lines = fs.readFileSync(statsPath(stateDir), 'utf8').split('\n').filter(Boolean);
    const rows = lines
      .slice(-Math.max(1, Number(limit) || 50))
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
    const n = rows.length;
    const sum = (f) => rows.reduce((a, r) => a + (Number(r?.[f]) || 0), 0);
    const peak = (f) => rows.reduce((a, r) => Math.max(a, Number(r?.[f]) || 0), 0);
    return {
      count: n,
      avgExpChars: n ? Math.round(sum('expChars') / n) : 0,
      peakExpChars: peak('expChars'),
      avgMemChars: n ? Math.round(sum('memChars') / n) : 0,
      peakMemChars: peak('memChars'),
      avgTotalChars: n ? Math.round(sum('totalChars') / n) : 0,
      peakTotalChars: peak('totalChars'),
      budget: peak('budget'),
      overBudget: rows.filter((r) => r?.overBudget).length,
      squeezed: rows.filter((r) => r?.squeezed).length,
      // 自省提示出现次数（2026-10-30）：用来确认"提醒"真的发出来了，而不是被冷却永远挡住。
      nudge: rows.filter((r) => r?.nudge === true).length,
      rows
    };
  } catch {
    return {
      count: 0, avgExpChars: 0, peakExpChars: 0, avgMemChars: 0, peakMemChars: 0,
      avgTotalChars: 0, peakTotalChars: 0, budget: 0, overBudget: 0, squeezed: 0, nudge: 0, rows: []
    };
  }
}

function appendHistory(stateDir, entry, ecfg) {
  const file = historyPath(stateDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = JSON.stringify(entry);
    fs.appendFileSync(file, line + '\n', 'utf8');
    // 历史太长就压掉最老的（保留最近 N 条）
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      const max = Number(ecfg?.historyMaxEntries) || EXPERIENCE_DEFAULTS.historyMaxEntries;
      if (lines.length > max) {
        fs.writeFileSync(file, lines.slice(-max).join('\n') + '\n', 'utf8');
      }
    } catch {
      /* 压缩失败不影响主流程 */
    }
  } catch {
    /* 审计失败不阻断——经验本身已经落盘 */
  }
}

// ── 中文友好的轻量相似度 ────────────────────────────────────
// 不引分词器：用「字 bigram 集合」算重叠，中文短句上效果接近关键词匹配，
// 且不受分词词典影响（群里的黑话、错字、缩写都能对上）。
function bigrams(text) {
  const s = String(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, '');
  const out = new Set();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  if (s.length === 1) out.add(s);
  return out;
}

function overlapScore(a, b) {
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const g of a) if (b.has(g)) hit++;
  return hit / Math.min(a.size, b.size);
}

/**
 * 召回：按当前消息找最相关的经验。
 * 打分 = 场景相似度 * 0.65 + 权重 * 0.35，低于 minScore 的丢弃。
 */
export function recallExperiences(stateDir, queryText, { ecfg = EXPERIENCE_DEFAULTS, limit, scope, rankBoost = null, admitExtra = null, via = '' } = {}) {
  const ret = (list) => {
    // 主动查询埋点（2026-12-11 晚）：只有宿主自己发起的召回才记 via='tool'。
    // 唤醒注入走 semanticRecall（那边统一记 via='inject'），这里不传 via 就不写盘，
    // 避免同一次召回被记两遍、把"主动查询率"算成两倍。
    if (via === 'tool') { try { recordRecall(stateDir, { via: 'tool', n: list.length, qlen: String(queryText || '').length }); } catch { /* 观测不影响召回 */ } }
    return list;
  };
  if (ecfg.enabled === false) return ret([]);
  const { items } = loadExperiences(stateDir, ecfg);
  if (!items.length) return ret([]);
  const q = bigrams(queryText);
  if (!q.size) return ret([]);
  const topN = Number.isFinite(Number(limit)) ? Number(limit) : ecfg.injectTopN;
  // 第二条字面通道（2026-12-11）：BM25。bigram 重合对「住哪 / 住址」这类换说法会判 0，
  // BM25 靠 IDF 与长度归一还能给分。两通道各自过闸后一起参与排序，不做硬性二选一。
  const bmTop = bm25Rank(items, queryText);
  const scored = [];
  for (const it of items) {
    // observe 层只在本层攒证据，不进提示词；noInject（E2"别再拿这个套我"）同样不念，但都留库可查。
    if (normalizeLayer(it) === 'observe' || it.noInject === true) continue;
    // 作用域闸：别人通道/别人 agent 的专属经验不往这里灌（global 与老条目照旧放行）。
    if (!scopeAllows(it.scope, scope)) continue;
    const sceneB = bigrams(`${it.scene || ''} ${(it.tags || []).join(' ')}`);
    const sim = overlapScore(q, sceneB);
    const bm = bmTop.get(it.id) || 0;
    const w = Number(it.weight) || 0.5;
    // 置信度（Where the Evidence Lives 2026）：初始 0.5，被印证 +0.1、被推翻置 0.4。
    // 注入按"可信 + 像"取，不再按"新"取。
    const conf = Number.isFinite(Number(it.conf)) ? Number(it.conf) : 0.5;
    // 相似度必须自己过闸：权重项不替它兜底（见 EXPERIENCE_DEFAULTS.minSim 的注释）。
    // 注意 0 是合法值（=关掉相似度闸），不能用 || 回默认。
    const minSim = Number.isFinite(Number(ecfg.minSim)) ? Number(ecfg.minSim) : EXPERIENCE_DEFAULTS.minSim;
    // 准入仍由 bigram 独裁（2026-12-11）：BM25 只参与**排序**，不做第二条准入通道。
    // 依据 test-experience-autoreflect ⑩ 的不变量——「长句只重叠一个 bigram 不该召回」。
    // 换说法（住哪 / 住址）的唯一正解是接 embedder，不是靠字面通道硬凑。
    // 2026-12-11 晚：语义通道（experience-semantic.js）通过 admitExtra 传入"向量上确实很近"的
    // id，由它单独放行；不传就还是 bigram 独裁——所以旧调用方与旧测试的判据一个字都没变。
    const admitted = sim > 0 && sim >= minSim;
    if (!admitted && !(admitExtra && admitExtra.has(it.id))) continue;
    const score = sim * 0.6 + w * 0.25 + conf * 0.15 + bm * 0.15 + (rankBoost ? Number(rankBoost.get(it.id)) || 0 : 0);
    if (score < ecfg.minScore) continue;
    // 来源信任只影响**排序**（系数 0.75~1.0），不改准入：
    // 否则老库一升级，整批 unknown 来源（trust 0.5）会大面积掉出注入，属于假回归。
    const trust = Number(it.source?.trust);
    const trustFactor = 0.75 + 0.25 * (Number.isFinite(trust) ? Math.min(1, Math.max(0, trust)) : 0.5);
    scored.push({ ...it, _score: score * trustFactor, _base: score, _trust: Number.isFinite(trust) ? trust : 0.5, _sim: sim, _bm25: bm, _layer: normalizeLayer(it) });
  }
  scored.sort((x, y) => y._score - x._score);
  return ret(scored.slice(0, Math.max(1, topN)));
}

/**
 * 注入前查重（2026-11-21 修）：按 query 找候选，但返回的是**同场景的重复条**。
 * 线上出现过「同一条经验被 reinforce 成若干条，措辞几乎一样、权重都 0.9+」的情况，
 * 一旦同时命中，注入文本里同一句话会念两三遍，比不注入还糟。
 * 判定：scene 的 bigram 相似度 >= threshold 视为同一场景（不看 action，因为重复条常常
 * 只是 action 说法略有出入）。
 */
export function findDuplicateExperiences(stateDir, { ecfg = EXPERIENCE_DEFAULTS, threshold = 0.72 } = {}) {
  const { items } = loadExperiences(stateDir, ecfg);
  if (items.length < 2) return [];
  const groups = [];
  for (const it of items) {
    const b = bigrams(it.scene || '');
    let placed = false;
    for (const g of groups) {
      const s = overlapScore(b, bigrams(g.rep.scene || ''));
      if (s >= threshold) { g.items.push({ ...it, _sim: Number(s.toFixed(2)) }); placed = true; break; }
    }
    if (!placed) groups.push({ rep: it, items: [it] });
  }
  return groups.filter((g) => g.items.length >= 2);
}

/** 把召回结果拼成注入文本（给唤醒提示词用）。没召回就返回空串，绝不硬凑。 */
export function buildExperienceBlock(list, { ecfg = EXPERIENCE_DEFAULTS, budgetChars } = {}) {
  if (!Array.isArray(list) || !list.length) return '';
  const lines = [];
  let used = 0;
  // budgetChars 由调用方按「记忆区总预算 - 已占用」算好传进来；
  // 不传就退回单块上限 injectMaxChars。
  const budget = Number.isFinite(Number(budgetChars))
    ? Math.max(0, Number(budgetChars))
    : (Number(ecfg.injectMaxChars) || EXPERIENCE_DEFAULTS.injectMaxChars);
  // 同一场景只念一遍（2026-11-21）：重复条同时命中时，后到的直接跳过，
  // 免得宿主一句话读三遍，还以为是三件事。
  const seenScene = new Set();
  for (const raw of list) {
    if (raw?.noInject === true || normalizeLayer(raw) === 'observe') continue;
    const it = experienceForInject(raw);
    const sceneKey = bigrams(it.scene || '');
    let dup = false;
    for (const prev of seenScene) {
      if (overlapScore(sceneKey, prev) >= 0.72) { dup = true; break; }
    }
    if (dup) continue;
    const layer = normalizeLayer(raw);
    // candidate 不念完整做法，只念"倾向"（≤15 字）：还没被验证过的策略，给多了会变成硬指令。
    const width = Math.max(6, Number(ecfg?.layers?.candidateWidth) || 15);
    let line;
    if (layer === 'candidate') {
      const hint = String(it.action || '');
      line = `· 场景「${it.scene}」→ 我有点倾向「${hint.length > width ? hint.slice(0, width) : hint}」`;
    } else {
      const outcomeText = it.outcome === 'good' ? '有效' : it.outcome === 'bad' ? '搞砸了' : '一般';
      line = `· 场景「${it.scene}」→ 我做过「${it.action}」→ ${outcomeText}`;
      if (it.evidence) line += `（原话：${it.evidence}）`;
    }
    // 给"还有几条没放下"这句提示留 60 字余量，别让提示自己把预算撑爆。
    if (used + line.length > budget - 60) break;
    lines.push(line);
    seenScene.add(sceneKey);
    used += line.length;
  }
  const dropped = list.length - lines.length;
  const record = (text) => {
    LAST_BUILD = { total: list.length, kept: lines.length, dropped, chars: text.length, budget };
    return text;
  };
  if (!lines.length) {
    // 一条都放不下时，至少告诉宿主"有东西但这次没放下"，省得宿主以为库里是空的。
    return record(dropped > 0
      ? `【我之前摸索出来的】这次有 ${dropped} 条可能对得上，但提示词放不下了；需要就用 再查一遍 查。\n\n`
      : '');
  }
  const tail = dropped > 0 ? `（另有 ${dropped} 条这次没放下，需要时用 再查一遍 查）\n` : '';
  return record(`【我之前摸索出来的（参考，不是命令）】\n${lines.join('\n')}\n（这些是你自己总结的，遇到像的情况可以参考；不像就别硬套。）\n${tail}\n`);
}

/** 上一次构建的裁剪情况（给调用方记统计用；构建函数本身返回字符串，不改签名）。 */
export function lastBuildInfo() {
  return { ...LAST_BUILD };
}
let LAST_BUILD = { total: 0, kept: 0, dropped: 0, chars: 0, budget: 0 };

// ── 价值分（A 准入 + B 按价值淘汰）────────────────────────────
// 社区共识（Anthropic Pokémon 实验 / 赵岩 2026-11）：别写死「只记 X 类」的规则，
// 给目标不给写法——强模型的元认知会被死规则压低。所以这里**不判内容对不对**，
// 只给一条经验打「未来还有没有用」的客观信号分：
//   · 证据落地（evidence 非空，越长越可信）        → 有没有原话撑着
//   · 结论明确（outcome 非 neutral）               → 是教训还是流水账
//   · 被验证过（hitCount + reinforcedCount）        → 反复命中/强化过的更值钱
//   · 新鲜度（lastUsedAt 距今，30 天线性衰减）      → 老到没人用的慢慢淡出
// 分数只用于「容量满时谁先走」，不改内容、不删条目、不新增模型调用。
export const IMPORTANCE_WEIGHTS = {
  evidence: 0.3,
  outcome: 0.2,
  validation: 0.3,
  freshness: 0.2
};

export function scoreImportance(item, { at = Date.now(), weights = IMPORTANCE_WEIGHTS } = {}) {
  if (!item || typeof item !== 'object') return 0;
  const ev = typeof item.evidence === 'string' ? item.evidence.length : 0;
  const evidence = Math.min(1, ev / 40);
  const outcome = item.outcome === 'good' || item.outcome === 'bad' ? 1 : 0.3;
  const hits = (Number(item.hitCount) || 0) + (Number(item.reinforcedCount) || 0) * 1.5;
  const validation = Math.min(1, hits / 6);
  const age = Math.max(0, at - (Number(item.lastUsedAt) || Number(item.createdAt) || at));
  const freshness = Math.max(0, 1 - age / (30 * 86400000));
  const s = (Number(weights?.evidence) || 0) * evidence
    + (Number(weights?.outcome) || 0) * outcome
    + (Number(weights?.validation) || 0) * validation
    + (Number(weights?.freshness) || 0) * freshness;
  return Number(s.toFixed(3));
}

// ── transcript 存疑审计（D）───────────────────────────────────
// 本机已有的 isGrounded（experience-autoreflect.js）只管写入时「证据在不在原文」。
// 这里补召回侧对照：拿最近对话核对经验的 evidence 还能不能落地，落不了地只标
// suspect + 写审计，**不删条目、不改内容**——社区共识「存疑不自动改，交人拍板」。
export function auditGrounding(stateDir, transcript, { ecfg = EXPERIENCE_DEFAULTS, at = Date.now() } = {}) {
  const store = loadExperiences(stateDir, ecfg);
  const file = path.join(stateDir, 'experience', 'suspect.jsonl');
  const tx = bigrams(transcript || '');
  const results = [];
  // 没有 transcript 就没有对照基准——不下任何结论，绝不因为「空」就把全库标成存疑。
  if (!tx.size) {
    return {
      ok: true, checked: store.items.length, suspects: [], note: 'no-transcript',
      results: store.items.map((it) => ({ id: it.id, scene: String(it.scene || '').slice(0, 40), covered: null, suspect: false }))
    };
  }
  for (const it of store.items) {
    const ev = bigrams(it.evidence || '');
    const covered = (ev.size && tx.size) ? [...ev].filter((g) => tx.has(g)).length / ev.size : 0;
    const suspect = ev.size > 0 && covered < 0.6;
    results.push({ id: it.id, scene: String(it.scene || '').slice(0, 40), covered: Number(covered.toFixed(2)), suspect });
    if (suspect) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, JSON.stringify({ at, id: it.id, covered: Number(covered.toFixed(2)), reason: 'evidence-not-in-recent-transcript' }) + '\n', 'utf8');
      } catch { /* 审计失败不阻断 */ }
    }
  }
  return { ok: true, checked: results.length, suspects: results.filter((r) => r.suspect), results };
}

// ── 语义库自动审计（D+）─────────────────────────────────────
// 用 text-embedding-v4 中文语义向量核对「经验的 evidence 还能不能在最近对话里落地」。
// 为什么升级：字面 bigram 对不上「早上跑步」和「有晨跑习惯」这类同义改写，
// 会把好经验误标存疑；语义向量按意思比对，覆盖同义/改写/口语缩写。
// 风险规避：
//   ① 双低才标：语义 < minSemantic 且字面 < minLexical，避免语义泛化误判；
//   ② 失败降级：无 key / 报错 / 维度不符 → 退回字面口径，审计不中断；
//   ③ 只标不删：写 suspect.jsonl，经验条目一个字不动，删不删由人拍板；
//   ④ 批量一次调用：句子+证据一次 embed，成本随条数线性可控；
//   ⑤ embedder 可注入：测试零网络、不烧额度。
export const SEMANTIC_AUDIT_DEFAULTS = Object.freeze({
  model: 'text-embedding-v4',
  dimensions: 1024,
  minSemantic: 0.42,
  minLexical: 0.35,
  maxSentences: 200,
  maxSentenceChars: 120,
  batchSize: 8,         // 百炼 embeddings 单次输入硬上限 10 条；留余量取 8，避免 400
  timeoutMs: 30000
});

function splitTranscript(text, maxSentences, maxChars) {
  const s = String(text || '').replace(/\s+/g, ' ');
  const chunks = s.split(/(?<=[。！？!?；;\n])|，/).map((x) => x.trim()).filter(Boolean);
  const out = [];
  for (const c of chunks) {
    if (c.length > maxChars) {
      for (let i = 0; i < c.length; i += maxChars) out.push(c.slice(i, i + maxChars));
    } else out.push(c);
  }
  return out.slice(-maxSentences);
}

/** 语义库自动审计：返回 {ok,checked,suspects,results,method,model,degraded,usage}。 */
export async function auditGroundingSemantic(stateDir, transcript, {
  ecfg = EXPERIENCE_DEFAULTS,
  at = Date.now(),
  options = {},
  embedder = null
} = {}) {
  const cfg = { ...SEMANTIC_AUDIT_DEFAULTS, ...(options || {}) };
  const store = loadExperiences(stateDir, ecfg);
  const file = path.join(stateDir, 'experience', 'suspect.jsonl');
  const sentences = splitTranscript(transcript, cfg.maxSentences, cfg.maxSentenceChars);
  const writeSuspect = (row) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify({ at, ...row }) + '\n', 'utf8');
    } catch { /* 审计失败不阻断主流程 */ }
  };

  if (!sentences.length) {
    return {
      ok: true, checked: store.items.length, suspects: [], note: 'no-transcript', method: 'semantic',
      results: store.items.map((it) => ({
        id: it.id, scene: String(it.scene || '').slice(0, 40), covered: null, semanticSim: null, suspect: false
      }))
    };
  }

  const items = store.items.filter((it) => String(it.evidence || '').trim());
  const evTexts = items.map((it) => String(it.evidence).slice(0, cfg.maxSentenceChars));
  const inputs = [...sentences, ...evTexts];
  const emb = typeof embedder === 'function' ? embedder : bailianEmbed;
  // 分批：百炼 embeddings 单次输入条数有限，200 句一次性塞进去会 400 → 静默降级。
  const batchSize = Math.max(1, Number(cfg.batchSize) || 20);
  const vectors = [];
  const usage = { prompt_tokens: 0, total_tokens: 0 };
  for (let i = 0; i < inputs.length; i += batchSize) {
    const batch = inputs.slice(i, i + batchSize);
    let r = null;
    try {
      r = await emb({ model: cfg.model, input: batch, dimensions: cfg.dimensions, timeoutMs: cfg.timeoutMs, log: cfg.log });
    } catch { r = null; }
    if (!r || !Array.isArray(r.vectors) || r.vectors.length !== batch.length) {
      vectors.length = 0;
      break;
    }
    vectors.push(...r.vectors);
    if (r.usage) {
      usage.prompt_tokens += Number(r.usage.prompt_tokens) || 0;
      usage.total_tokens += Number(r.usage.total_tokens) || 0;
    }
  }
  const useSemantic = vectors.length === inputs.length && !!vectors[0]?.length;
  const res = useSemantic ? { vectors, usage } : null;
  const txVecs = useSemantic ? res.vectors.slice(0, sentences.length) : [];
  const evVecs = useSemantic ? res.vectors.slice(sentences.length) : [];
  const txB = bigrams(sentences.join(' '));
  const byId = new Map(items.map((it, i) => [it.id, i]));
  const results = [];

  for (const it of store.items) {
    const ev = bigrams(it.evidence || '');
    const lexical = (ev.size && txB.size) ? [...ev].filter((g) => txB.has(g)).length / ev.size : 0;
    const idx = byId.get(it.id);
    let semantic = null;
    if (useSemantic && idx !== undefined) {
      semantic = 0;
      for (const v of txVecs) semantic = Math.max(semantic, cosine(evVecs[idx], v));
      semantic = Number(semantic.toFixed(4));
    }
    const suspect = ev.size > 0 && (
      useSemantic
        ? (semantic < cfg.minSemantic && lexical < cfg.minLexical)
        : lexical < 0.6
    );
    results.push({
      id: it.id,
      scene: String(it.scene || '').slice(0, 40),
      covered: Number(lexical.toFixed(2)),
      semanticSim: semantic,
      suspect,
      method: useSemantic ? 'semantic' : 'lexical-fallback'
    });
    if (suspect) {
      writeSuspect({
        id: it.id,
        covered: Number(lexical.toFixed(2)),
        semanticSim: semantic,
        method: useSemantic ? 'semantic' : 'lexical-fallback',
        model: useSemantic ? cfg.model : null,
        reason: useSemantic ? 'semantic-and-lexical-not-grounded' : 'embedding-unavailable-lexical-only'
      });
    }
  }
  return {
    ok: true, checked: results.length,
    suspects: results.filter((r) => r.suspect), results,
    method: useSemantic ? 'semantic' : 'lexical-fallback',
    model: useSemantic ? cfg.model : null,
    degraded: !useSemantic,
    sentences: sentences.length,
    usage: res?.usage || null
  };
}

// ── 写入 ────────────────────────────────────────────────────

function norm(s, max) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 合并/去重时保留信息量更大的证据：取更长的，不盲目用新条覆盖旧条。 */
function pickLongerEvidence(cur, incoming) {
  const a = typeof cur === 'string' ? cur : '';
  const b = typeof incoming === 'string' ? incoming : '';
  return b.length > a.length ? b : a;
}

function mergeTags(a = [], b = []) {
  const set = new Set(
    [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]
      .map((t) => String(t).trim()).filter(Boolean)
  );
  return [...set].slice(0, 6);
}

/**
 * 记一条经验。
 * @param {{scene:string, action:string, outcome?:'good'|'bad'|'neutral', evidence?:string, tags?:string[], note?:string}} input
 */
export function addExperience(stateDir, input = {}, { ecfg = EXPERIENCE_DEFAULTS, at = Date.now() } = {}) {
  if (ecfg.enabled === false) return { ok: false, error: '策略经验层现在是关着的。' };

  const scene = norm(input.scene, ecfg.maxCharsPerField);
  const action = norm(input.action, ecfg.maxCharsPerField);
  const evidence = norm(input.evidence, ecfg.maxEvidenceChars);
  const outcome = ['good', 'bad', 'neutral'].includes(input.outcome) ? input.outcome : 'neutral';
  // D1：层与适用条件。宿主主动 learn 工具 记的是 strategy（已想清楚的做法）；
  // 自动反刍写入 observe（先只记不念，等攒够次数再升级）。
  const layer = EXPERIENCE_LAYERS.includes(input.layer) ? input.layer : 'strategy';
  const when = norm(input.when, 80);
  const conf = Number.isFinite(Number(input.conf)) ? Math.min(1, Math.max(0, Number(input.conf))) : 0.5;
  // 来源与信任（2026-12-11）：低信任来源（web/未标注的外部内容）不许直接进
  // strategy/candidate——它只能当草稿躺在 observe 层攒证据，等被印证了再升级。
  const source = normalizeSource(input.source);
  const lowTrustSource = input.source != null && source.trust < 0.4;
  const layerEff = lowTrustSource ? 'observe' : layer;
  if (!scene) return { ok: false, error: '得说清是什么场景——不然这条经验以后没法对上号。' };
  if (!action) return { ok: false, error: '得说清你当时是怎么做的。' };

  // 宪法闸：不允许把"越权"包装成经验夹带进来。
  const joined = `${scene}\n${action}\n${evidence}`;
  const v = detectViolation(joined);
  if (v.violated) {
    return { ok: false, error: `这条不能记：${v.why}（命中了「${v.hit}」）。宪法里写清楚了你不能改底线，记成经验也不行。` };
  }

  const store = loadExperiences(stateDir, ecfg);
  const tags = Array.isArray(input.tags)
    ? input.tags.map((t) => norm(t, 24)).filter(Boolean).slice(0, 6)
    : [];

  // 语义相似去重（A 方案）：scene+action 的 bigram 语义相似度 >= dedupSimilarity 且 outcome 相同，
  // 视为同一条经验 → 更新原条而非新增，避免「意思差不多但说法不同」的条目堆起来。
  // 关键：outcome 相反的（如「该做 X」vs「不该做 X」）绝不合并——那是两种教训。
  const dedupSim = Number(ecfg?.dedupSimilarity);
  if (Number.isFinite(dedupSim) && dedupSim > 0) {
    const newB = bigrams(`${scene} ${action}`);
    let best = null, bestSim = 0;
    for (const it of store.items) {
      // 跨层不合并：observe 的草稿不能把一条想清楚的 strategy 吞掉。
      if (normalizeLayer(it) !== layerEff) continue;
      if (it.outcome !== outcome) continue; // 结论不同的不并
      const ib = bigrams(`${it.scene || ''} ${it.action || ''}`);
      const s = overlapScore(newB, ib);
      if (s > bestSim) { bestSim = s; best = it; }
    }
    if (best && bestSim >= dedupSim) {
      best.weight = Math.min(1.0, (Number(best.weight) || 0.5) + 0.15);
      best.outcome = outcome;
      best.evidence = pickLongerEvidence(best.evidence, evidence);
      best.when = pickLongerEvidence(best.when, when);
      // 置信度：同一场景又被印证一次 +0.1（封顶 1）。
      best.conf = Math.min(1, (Number(best.conf) || 0.5) + 0.1);
      best.lastUsedAt = at;
      // 2026-11-27：命中和强化分开记。hitCount 只记「被召回」，
      // reinforcedCount 记「同一场景又被验证了一次」——否则看板上的「命中」
      // 会被强化和召回混着涨，看不出到底是哪一步在起作用。
      best.reinforcedCount = (Number(best.reinforcedCount) || 0) + 1;
      best.tags = mergeTags(best.tags, tags);
      best.importance = scoreImportance(best, { at });
      const saved = persist(stateDir, store, ecfg, { action: 'reinforce', id: best.id, note: input.note || '', dedupSim: Number(bestSim.toFixed(2)), deduped: true });
      return saved.ok
        ? { ok: true, reinforced: true, deduped: true, similarity: Number(bestSim.toFixed(2)), item: best, total: saved.total, max: effectiveMaxItems(stateDir, ecfg) }
        : saved;
    }
  }

  // 同场景同做法视为同一条：更新权重与时间，不重复堆。
  const same = store.items.find((i) => normalizeLayer(i) === layerEff && i.scene === scene && i.action === action);
  if (same) {
    same.weight = Math.min(1.0, (Number(same.weight) || 0.5) + 0.15);
    same.outcome = outcome;
    same.evidence = pickLongerEvidence(same.evidence, evidence);
    same.when = pickLongerEvidence(same.when, when);
    same.conf = Math.min(1, (Number(same.conf) || 0.5) + 0.1);
    same.lastUsedAt = at;
    same.reinforcedCount = (Number(same.reinforcedCount) || 0) + 1;
    same.importance = scoreImportance(same, { at });
    const saved = persist(stateDir, store, ecfg, { action: 'reinforce', id: same.id, note: input.note || '' });
    return saved.ok
      ? { ok: true, reinforced: true, item: same, total: saved.total, max: effectiveMaxItems(stateDir, ecfg) }
      : saved;
  }

  const item = {
    id: crypto.randomBytes(6).toString('hex'),
    scene,
    action,
    outcome,
    evidence,
    tags,
    layer: layerEff,
    source,
    scope: normalizeScope(input.scope),
    when,
    conf,
    weight: outcome === 'good' ? 0.65 : outcome === 'bad' ? 0.6 : 0.5,
    hitCount: 0,
    createdAt: at,
    lastUsedAt: at,
    // A：写入即打价值分（四信号，零模型调用）。老条目没有这个字段也没关系，淘汰时会即时算。
    importance: scoreImportance({ evidence, outcome, hitCount: 0, reinforcedCount: 0, lastUsedAt: at }, { at })
  };
  store.items.push(item);

  // 超限处理（C→B）：先试纯本地精炼合并（有快照回滚、零模型调用、不生成新文案），
  // 合并后仍超限才按价值分淘汰。上限取"宿主调过的容量"（在硬顶以内）。
  // D3：observe 层单独计自己的上限，不挤占 strategy 的 maxItems——草稿再多也不该把真策略挤走。
  const max = effectiveMaxItems(stateDir, ecfg);
  const counted = () => store.items.filter((i) => normalizeLayer(i) !== 'observe');
  if (counted().length > max) {
    let consolidated = 0;
    if (ecfg.refineOnOverflow !== false) {
      try {
        const ref = refineExperiences(stateDir, { ecfg, at });
        if (ref.ok && !ref.dryRun && ref.removedCount > 0) {
          consolidated = ref.removedCount;
          // 精炼重写了整库，重新读回来再淘汰，避免用旧数组覆盖掉合并结果。
          const fresh = loadExperiences(stateDir, ecfg);
          store.items = fresh.items;
        }
      } catch { /* 精炼失败不影响主流程，照常按价值淘汰 */ }
    }
    // B：按价值分淘汰——分低的先走；同分再比旧（日期兜底）。
    // 价值分已含新鲜度，这里只做稳定的次级排序，不再用 weight*0.7+时间*0.3 那套。
    const imp = (i) => Number.isFinite(Number(i.importance)) ? Number(i.importance) : scoreImportance(i, { at });
    const pool = counted();
    const sorted = [...pool].sort((a, b) => {
      const ia = imp(a), ib = imp(b);
      if (ia !== ib) return ia - ib;
      return (Number(a.lastUsedAt) || 0) - (Number(b.lastUsedAt) || 0);
    });
    const dropN = pool.length - max;
    const drop = new Set(sorted.slice(0, Math.max(0, dropN)).map((i) => i.id));
    if (drop.size) {
      // 淘汰进归档而不是凭空消失（TierMem：超预算先降档，留"有过这条"的痕迹）。
      archiveItems(stateDir, store.items.filter((i) => drop.has(i.id)), { at, reason: 'evict-by-value', ecfg });
      store.items = store.items.filter((i) => !drop.has(i.id));
    }
    // 淘汰结果写进历史，便于回溯"谁被挤掉了、当时价值分多少"。
    if (dropN > 0) {
      try { appendHistory(stateDir, { at, action: 'evict-by-value', evicted: sorted.slice(0, dropN).map((i) => ({ id: i.id, importance: imp(i) })), consolidated }, ecfg); } catch { /* 审计失败不阻断 */ }
    }
  }

  // observe 层自己的上限：按"最久没用 + 最旧"淘汰，同样进归档。
  if (normalizeLayer(item) === 'observe') {
    const observeCap = Math.max(50, Number(ecfg?.layers?.observeMax) || EXPERIENCE_DEFAULTS.layers.observeMax);
    const obs = store.items.filter((i) => normalizeLayer(i) === 'observe');
    if (obs.length > observeCap) {
      const sortedObs = [...obs].sort((a, b) => (Number(a.lastUsedAt) || 0) - (Number(b.lastUsedAt) || 0));
      const dropObs = new Set(sortedObs.slice(0, obs.length - observeCap).map((i) => i.id));
      archiveItems(stateDir, store.items.filter((i) => dropObs.has(i.id)), { at, reason: 'observe-over-limit', ecfg });
      store.items = store.items.filter((i) => !dropObs.has(i.id));
      try { appendHistory(stateDir, { at, action: 'evict-observe', evicted: [...dropObs], observeCap }, ecfg); } catch { /* 审计失败不阻断 */ }
    }
  }

  const saved = persist(stateDir, store, ecfg, { action: 'add', id: item.id, note: input.note || '' });
  return saved.ok ? { ok: true, item, total: store.items.length, max } : saved;
}

function persist(stateDir, store, ecfg, hist = {}) {
  const lock = acquireStoreLock(stateDir);
  try {
    // 兜底合并：只把"别人在我读完之后新写的条目"按 id 并回来。
    // 判据优先用 readIds（我读盘时见过的 id 集合）：不在 mine、也不在 readIds 的 = 别人后写的；
    // 在 readIds 里但我这次删掉了的 = 我主动淘汰的，不复活。
    // 合并**与锁无关**：锁超时是 fail-open 照写，那一笔如果不合并，就是整段覆盖别人的新增
    //（2026-12-11 CI 偶发丢 1 条的第二个来源）。
    const baseUpdatedAt = Number(store.updatedAt) || 0;
    const readIds = store.readIds instanceof Set ? store.readIds : null;
    let mergedFromDisk = 0;
    const mergeFrom = (diskItems) => {
      if (!Array.isArray(diskItems)) return 0;
      const mine = new Set(store.items.map((i) => i.id));
      const extra = diskItems.filter((i) => {
        if (!i || !i.id || mine.has(i.id)) return false;
        if (readIds) return !readIds.has(i.id); // 快照口径：读的时候没有 = 别人后写的
        return (Number(i.createdAt) || 0) > baseUpdatedAt; // 没有快照的旧调用方退回时间戳口径
      });
      if (extra.length) store.items.push(...extra);
      return extra.length;
    };
    try {
      mergedFromDisk += mergeFrom(JSON.parse(fs.readFileSync(storePath(stateDir), 'utf8'))?.items);
    } catch { /* 文件不存在/半截：按我这份写 */ }

    // 读回校验 + 重放（无锁也可能并行）：锁超时 fail-open 时两个进程都拿到锁之外的机会，
    // A 读完盘、B 也读完盘、A 先写、B 后写 —— B 那笔合并发生在 A 写之前，于是 A 的条目被覆盖。
    // 兜法：写完立刻读回来，只要"我这份里的 id 有缺"就说明被盖了，把盘上的并进来再写一遍。
    // 每次重放都会带上对手那笔，所以最多 3 次必然收敛。
    let replayed = 0;
    for (let pass = 0; pass < 4; pass += 1) {
      store.updatedAt = Date.now();
      atomicWrite(storePath(stateDir), JSON.stringify(store, null, 2) + '\n');
      let disk = null;
      try { disk = JSON.parse(fs.readFileSync(storePath(stateDir), 'utf8')); } catch { break; }
      const onDisk = new Set((Array.isArray(disk?.items) ? disk.items : []).map((i) => i?.id));
      const lost = store.items.some((i) => !onDisk.has(i.id));
      if (!lost) break;
      replayed += 1;
      mergedFromDisk += mergeFrom(disk?.items);
    }
    appendHistory(stateDir, {
      at: store.updatedAt,
      ...hist,
      ...(mergedFromDisk ? { mergedFromDisk } : {}),
      ...(replayed ? { replayed } : {}),
      ...(lock.ok ? {} : { lockTimeout: true }),
      total: store.items.length,
      ids: store.items.map((i) => i.id)
    }, ecfg);
    return { ok: true, total: store.items.length, ...(mergedFromDisk ? { mergedFromDisk } : {}), ...(replayed ? { replayed } : {}) };
  } catch (error) {
    return { ok: false, error: `保存失败：${error?.message ?? error}` };
  } finally {
    releaseStoreLock(lock);
  }
}

/**
 * 每轮唤醒调一次：维护权重。
 *
 * D7（2026-12-06）：权重改由**使用信号**决定，去掉匀速衰减。
 * 旧口径（每条每轮 -0.02）实测把所有权重压到地板：18 条经验里 12 条 weight<0.31，
 * 不是"用得少"，是"没人有机会用"。现在：
 *   · 有回流记录的条目 → 权重 = 0.5 + repeat×0.15 − bad×0.2（纯本地，零模型调用）；
 *   · 有命中但没结算的 → 命中时小幅回升（旧行为保留）；
 *   · 两者都没有 → 不动（decayPerWake=0）；想看旧行为把 decayPerWake 调回 >0 即可。
 * 低于地板的进 archive.jsonl（不是硬删），质量差也不会凭空消失。
 */
export function decayExperiences(stateDir, recalledIds = [], { ecfg = EXPERIENCE_DEFAULTS, at = Date.now() } = {}) {
  if (ecfg.enabled === false) return { ok: true, changed: false };
  const store = loadExperiences(stateDir, ecfg);
  if (!store.items.length) return { ok: true, changed: false };
  const hit = new Set(Array.isArray(recalledIds) ? recalledIds : []);
  let usage = { byId: {} };
  try { usage = readUsage(stateDir, { limit: 2000 }); } catch { /* 账本读不到就退回旧口径 */ }
  const byId = usage?.byId || {};
  const floor = Number(ecfg.floorWeight) || 0.15;
  const uniform = Number(ecfg.decayPerWake) || 0;
  let changed = false;
  const kept = [];
  const dropped = [];
  for (const it of store.items) {
    const layer = normalizeLayer(it);
    const u = byId[it.id];
    const derived = u
      ? Math.min(1, Math.max(0, 0.5 + Math.min(0.45, (Number(u.repeat) || 0) * 0.15) - Math.min(0.35, (Number(u.bad) || 0) * 0.2)))
      : null;
    if (hit.has(it.id)) {
      const base = Math.max(Number(it.weight) || 0.5, derived ?? 0);
      it.weight = Math.min(1.0, base + 0.05);
      it.lastUsedAt = at;
      it.hitCount = (Number(it.hitCount) || 0) + 1;
      it.importance = scoreImportance(it, { at });
      changed = true;
      kept.push(it);
      continue;
    }
    // observe 是草稿层：权重不参与"用进废退"，只按 TTL/上限清（见 promoteExperiences/gcExperiences）。
    if (layer === 'observe') { kept.push(it); continue; }
    let w = derived !== null ? derived : (Number(it.weight) || 0.5);
    // 兼容开关：只有管理员显式把 decayPerWake 调回 >0，才恢复"每轮匀速变淡"。
    if (derived === null && uniform > 0) w -= uniform;
    if (w < floor) { dropped.push(it); changed = true; continue; }
    if (w !== it.weight) {
      it.weight = Number(w.toFixed(3));
      it.importance = scoreImportance(it, { at });
      changed = true;
    }
    kept.push(it);
  }
  store.items = kept;
  if (dropped.length) archiveItems(stateDir, dropped, { at, reason: 'faded-below-floor', ecfg });
  if (changed) persist(stateDir, store, ecfg, { action: 'decay', recalled: [...hit], faded: dropped.map((i) => i.id) });
  return { ok: true, changed, total: store.items.length, faded: dropped.length };
}

/** 宿主主动删掉一条记错的经验。 */
export function removeExperience(stateDir, { id, scene, ecfg = EXPERIENCE_DEFAULTS } = {}) {
  const store = loadExperiences(stateDir, ecfg);
  const before = store.items.length;
  store.items = store.items.filter((i) => (id ? i.id !== id : i.scene !== scene));
  if (store.items.length === before) return { ok: false, error: '没找到这条经验。' };
  const saved = persist(stateDir, store, ecfg, { action: 'remove', id: id || '', scene: scene || '' });
  return saved.ok ? { ok: true, removed: before - store.items.length, total: store.items.length } : saved;
}

export function listExperiences(stateDir, { ecfg = EXPERIENCE_DEFAULTS, limit = 20 } = {}) {
  const store = loadExperiences(stateDir, ecfg);
  return store.items
    .slice()
    .sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0))
    .slice(0, limit);
}

// ── 精炼合并（B 方案）──────────────────────────────────────────
// 把「语义相近、结论相同」的若干条经验聚成一簇，合并成一条代表条目：
//   代表条 = 簇里命中次数最高者（并列比权重、再比更新时间）；
//   合并后 hitCount = 簇内求和，weight = 取最高，evidence = 取最长（信息量最大），
//   tags = 合并去重，lastUsedAt = 取最新，createdAt = 取最早。
// 只做「聚合」不做「生成新文案」——不改写宿主的原文，避免丢细节或编造。
// 写盘前自动快照原库（refine-backup-<ts>.json），出问题回滚即恢复。
function archivePath(stateDir) {
  return path.join(stateDir, 'experience', 'archive.jsonl');
}
function gcNotesPath(stateDir) {
  return path.join(stateDir, 'experience', 'gc-notes.jsonl');
}
function proposalsPath(stateDir) {
  return path.join(stateDir, 'experience', 'proposals.json');
}

// ── 精炼/回滚域已搬到 experience-refine.js（工厂注入，避开反向依赖）──
let __refine = null;
function getRefine() {
  if (!__refine) {
    __refine = createExperienceRefine({ EXPERIENCE_DEFAULTS, loadExperiences, bigrams, overlapScore, normalizeLayer, persist, mergeTags });
  }
  return __refine;
}
export function refineExperiences(stateDir, opts) { return getRefine().refineExperiences(stateDir, opts); }
export function listRefineBackups(stateDir) { return getRefine().listRefineBackups(stateDir); }
export function rollbackRefine(stateDir, backupName, opts) { return getRefine().rollbackRefine(stateDir, backupName, opts); }

/** 归档：淘汰/合并/改写的旧值落这里，库变干净但证据不丢（TierMem：删行不如降档）。 */
export function archiveItems(stateDir, items, { at = Date.now(), reason = 'archive', ecfg = EXPERIENCE_DEFAULTS } = {}) {
  if (!Array.isArray(items) || !items.length) return { ok: true, count: 0 };
  try {
    const file = archivePath(stateDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, items.map((it) => JSON.stringify({ at, reason, item: it })).join('\n') + '\n', 'utf8');
    const all = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const keep = Math.max(200, Number(ecfg?.historyMaxEntries) || 2000);
    if (all.length > keep) fs.writeFileSync(file, all.slice(-keep).join('\n') + '\n', 'utf8');
    return { ok: true, count: items.length };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

export function readArchive(stateDir, { limit = 200 } = {}) {
  try {
    const lines = fs.readFileSync(archivePath(stateDir), 'utf8').split('\n').filter(Boolean);
    const rows = lines.slice(-Math.max(1, Number(limit) || 200))
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
    return { count: rows.length, rows };
  } catch {
    return { count: 0, rows: [] };
  }
}

/** 同场景族分组：中文 bigram 重叠 ≥ 门槛即同族（dsh-dafeiyu-life 的合并口径）。 */
function familyGroups(items, { threshold = 0.35 } = {}) {
  const groups = [];
  for (const it of items) {
    const b = bigrams(it.scene || '');
    let placed = false;
    for (const g of groups) {
      if (normalizeLayer(g.rep) !== normalizeLayer(it)) continue;
      const s = overlapScore(b, bigrams(g.rep.scene || ''));
      if (s >= threshold) { g.items.push(it); placed = true; break; }
    }
    if (!placed) groups.push({ rep: it, items: [it] });
  }
  return groups;
}

/**
 * D3–D5：observe → candidate → strategy 的升级，以及 observe 的 TTL。
 * 纯本地、幂等；只在真有变化时写盘。
 */
export function promoteExperiences(stateDir, { ecfg = EXPERIENCE_DEFAULTS, at = Date.now(), usageStats = null } = {}) {
  if (ecfg.enabled === false) return { ok: false, error: '策略经验层现在是关着的。' };
  const L = ecfg.layers || EXPERIENCE_DEFAULTS.layers;
  if (L.enabled === false) return { ok: true, skipped: 'layers-off', promoted: 0, toStrategy: 0, expired: 0, total: loadExperiences(stateDir, ecfg).items.length };
  const store = loadExperiences(stateDir, ecfg);
  if (!store.items.length) return { ok: true, promoted: 0, toStrategy: 0, expired: 0, demoted: 0, total: 0 };
  let usage = usageStats;
  if (!usage) { try { usage = readUsage(stateDir, { limit: 2000 }); } catch { usage = { byId: {} }; } }
  const byId = usage?.byId || {};

  const report = { ok: true, promoted: 0, toStrategy: 0, demoted: 0, expired: 0, mergedObserve: 0 };
  const dropIds = new Set();
  const toArchive = [];

  // ① observe TTL：草稿不是档案，14 天没升级就归档（不是硬删）。
  const ttl = Math.max(1, Number(L.observeTTLDays) || 14) * 86400000;
  for (const it of store.items) {
    if (normalizeLayer(it) !== 'observe') continue;
    const born = Number(it.createdAt) || 0;
    if (born && at - born > ttl) {
      dropIds.add(it.id);
      toArchive.push(it);
      report.expired++;
    }
  }

  // ② 同场景族累计 ≥N 次 → 合成 1 条 candidate（Hippo：不逐条追加，重叠就合并）。
  const observe = store.items.filter((i) => normalizeLayer(i) === 'observe' && !dropIds.has(i.id));
  const groups = familyGroups(observe, { threshold: Number(L.familySimilarity) || 0.35 });
  for (const g of groups) {
    if (g.items.length < Math.max(2, Number(L.promoteFamilyCount) || 3)) continue;
    const newest = [...g.items].sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))[0];
    const counts = {};
    for (const m of g.items) counts[m.outcome] = (counts[m.outcome] || 0) + 1;
    const outcome = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || newest.outcome || 'neutral';
    const best = [...g.items].sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0))[0];
    const whenText = g.items.map((m) => String(m.when || '')).sort((x, y) => y.length - x.length)[0] || '';
    const evidence = g.items.map((m) => String(m.evidence || '')).sort((x, y) => y.length - x.length)[0] || '';
    const conf = Math.min(1, g.items.reduce((s, m) => s + (Number(m.conf) || 0.5), 0) / g.items.length + 0.05);
    const candidate = store.items.find((i) => normalizeLayer(i) === 'candidate'
      && overlapScore(bigrams(i.scene || ''), bigrams(best.scene || '')) >= (Number(L.familySimilarity) || 0.35));
    if (candidate) {
      candidate.observeCount = (Number(candidate.observeCount) || 0) + g.items.length;
      candidate.outcome = outcome;
      candidate.evidence = pickLongerEvidence(candidate.evidence, evidence);
      candidate.when = pickLongerEvidence(candidate.when, whenText);
      candidate.conf = Math.max(Number(candidate.conf) || 0.5, conf);
      candidate.lastUsedAt = at;
    } else {
      store.items.push({
        id: crypto.randomBytes(6).toString('hex'),
        scene: best.scene,
        action: best.action,
        outcome,
        evidence,
        tags: g.items.reduce((acc, m) => mergeTags(acc, m.tags), []),
        layer: 'candidate',
        when: whenText,
        conf,
        weight: 0.5,
        hitCount: 0,
        observeCount: g.items.length,
        createdAt: at,
        lastUsedAt: at,
        importance: scoreImportance({ evidence, outcome, lastUsedAt: at }, { at })
      });
      report.promoted++;
    }
    // 原始 observe 条被合并 → 归档，避免同一件事既在草稿又在候选里各算一份。
    for (const m of g.items) { dropIds.add(m.id); toArchive.push(m); report.mergedObserve++; }
  }

  // ③ candidate 被用且结果正 ≥N 次 → strategy；反复被否定 → 退回 observe（用进废退）。
  const repeatsNeed = Math.max(1, Number(L.strategyRepeats) || 2);
  for (const it of store.items) {
    if (normalizeLayer(it) !== 'candidate' || dropIds.has(it.id)) continue;
    const u = byId[it.id] || {};
    const repeat = Number(u.repeat) || 0;
    const bad = Number(u.bad) || 0;
    if (repeat >= repeatsNeed && repeat > bad) {
      it.layer = 'strategy';
      it.conf = Math.min(1, (Number(it.conf) || 0.5) + 0.1);
      it.weight = Math.min(1, Math.max(Number(it.weight) || 0.5, 0.65));
      it.promotedAt = at;
      report.toStrategy++;
    } else if (bad >= 2 && repeat <= bad) {
      it.layer = 'observe';
      it.conf = Math.max(0.2, (Number(it.conf) || 0.5) - 0.2);
      it.createdAt = at; // 退回草稿重新计时，别立刻被 TTL 清掉
      report.demoted++;
    }
  }

  const kept = store.items.filter((i) => !dropIds.has(i.id));
  if (toArchive.length) archiveItems(stateDir, toArchive, { at, reason: 'observe-promoted-or-expired', ecfg });
  const changed = report.promoted || report.toStrategy || report.demoted || report.expired || report.mergedObserve;
  if (changed) {
    store.items = kept;
    const saved = persist(stateDir, store, ecfg, {
      action: 'promote',
      promoted: report.promoted, toStrategy: report.toStrategy,
      demoted: report.demoted, expired: report.expired, mergedObserve: report.mergedObserve
    });
    if (!saved.ok) return saved;
  }
  report.total = kept.length;
  report.layers = countLayers(kept);
  return report;
}

function countLayers(items) {
  const out = { observe: 0, candidate: 0, strategy: 0 };
  for (const it of items) out[normalizeLayer(it)] = (out[normalizeLayer(it)] || 0) + 1;
  return out;
}

/**
 * D6：冲突合并。同层同族里：
 *   · 结论相同 → 合成一条（when 取更具体，evidence 取更新，hitCount 求和）；
 *   · 结论相反 → 只留证据最新的那条，旧的进归档（MEMOIR：矛盾才替换，否则追加）。
 */
export function mergeExperiences(stateDir, { ecfg = EXPERIENCE_DEFAULTS, at = Date.now() } = {}) {
  if (ecfg.enabled === false) return { ok: false, error: '策略经验层现在是关着的。' };
  const L = ecfg.layers || EXPERIENCE_DEFAULTS.layers;
  const store = loadExperiences(stateDir, ecfg);
  const candidates = store.items.filter((i) => normalizeLayer(i) !== 'observe');
  if (candidates.length < 2) return { ok: true, merged: 0, conflicts: 0, total: store.items.length };
  const groups = familyGroups(candidates, { threshold: Number(L.familySimilarity) || 0.35 });
  const drop = new Set();
  const archive = [];
  let merged = 0, conflicts = 0;
  for (const g of groups) {
    if (g.items.length < 2) continue;
    const outcomes = new Set(g.items.map((m) => m.outcome || 'neutral'));
    const newest = [...g.items].sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))[0];
    const longestWhen = g.items.map((m) => String(m.when || '')).sort((a, b) => b.length - a.length)[0] || '';
    if (outcomes.size === 1) {
      const rep = [...g.items].sort((a, b) => {
        const ha = (Number(a.hitCount) || 0) + (Number(a.reinforcedCount) || 0) * 1.5;
        const hb = (Number(b.hitCount) || 0) + (Number(b.reinforcedCount) || 0) * 1.5;
        return hb - ha || (Number(b.weight) || 0) - (Number(a.weight) || 0);
      })[0];
      rep.hitCount = g.items.reduce((s, m) => s + (Number(m.hitCount) || 0), 0);
      rep.reinforcedCount = g.items.reduce((s, m) => s + (Number(m.reinforcedCount) || 0), 0);
      rep.weight = Math.max(...g.items.map((m) => Number(m.weight) || 0));
      rep.conf = Math.max(...g.items.map((m) => Number(m.conf) || 0.5));
      rep.evidence = String(newest.evidence || rep.evidence || '');
      rep.when = longestWhen;
      rep.tags = g.items.reduce((acc, m) => mergeTags(acc, m.tags), []);
      rep.lastUsedAt = Math.max(...g.items.map((m) => Number(m.lastUsedAt) || 0));
      rep.createdAt = Math.min(...g.items.map((m) => Number(m.createdAt) || Infinity)) || rep.createdAt;
      rep.mergedFrom = g.items.filter((m) => m.id !== rep.id).map((m) => m.id);
      for (const m of g.items) if (m.id !== rep.id) { drop.add(m.id); archive.push(m); }
      merged++;
    } else {
      // 冲突：留证据最新的，when 取更具体的（把适用条件写清楚，别让下次又混）。
      newest.when = longestWhen;
      for (const m of g.items) if (m.id !== newest.id) { drop.add(m.id); archive.push(m); }
      conflicts++;
    }
  }
  if (!drop.size) return { ok: true, merged: 0, conflicts: 0, total: store.items.length };
  store.items = store.items.filter((i) => !drop.has(i.id));
  archiveItems(stateDir, archive, { at, reason: 'merged-or-superseded-conflict', ecfg });
  const saved = persist(stateDir, store, ecfg, { action: 'merge', merged, conflicts, removed: drop.size });
  return saved.ok
    ? { ok: true, merged, conflicts, removed: drop.size, total: store.items.length, layers: countLayers(store.items) }
    : saved;
}

function readGcState(stateDir) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(stateDir, 'experience', 'gc-state.json'), 'utf8'));
    return { lastGcAt: Number(d?.lastGcAt) || 0 };
  } catch {
    return { lastGcAt: 0 };
  }
}

export function readGcNotes(stateDir, { limit = 20 } = {}) {
  try {
    const lines = fs.readFileSync(gcNotesPath(stateDir), 'utf8').split('\n').filter(Boolean);
    return lines.slice(-Math.max(1, Number(limit) || 20))
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * D8/D9：压力触发 GC（STRATA）+ 先诊断后处方（AEL）。
 * 不到阈值一律不动；到了阈值也不立刻清——先写一行可读诊断，再合并同族、清过期草稿，
 * 仍然过密才按价值分淘汰（进归档）。
 */
export function gcExperiences(stateDir, { ecfg = EXPERIENCE_DEFAULTS, at = Date.now(), usageStats = null, force = false, squeezed = undefined } = {}) {
  if (ecfg.enabled === false) return { ok: false, error: '策略经验层现在是关着的。' };
  const L = ecfg.layers || EXPERIENCE_DEFAULTS.layers;
  if (L.enabled === false) return { ok: true, ran: false, skipped: 'layers-off' };
  const store = loadExperiences(stateDir, ecfg);
  const max = effectiveMaxItems(stateDir, ecfg);
  const counted = store.items.filter((i) => normalizeLayer(i) !== 'observe').length;
  let sq = squeezed;
  if (sq === undefined) {
    try { sq = readInjectStats(stateDir, { limit: 500 }).squeezed; } catch { sq = 0; }
  }
  const pressure = counted >= Math.ceil(max * (Number(L.gcPressureRatio) || 0.8)) || Number(sq) >= Number(L.gcSqueezeCount);
  const gcState = readGcState(stateDir);
  if (!pressure && !force) {
    return { ok: true, ran: false, pressure: false, counted, max, squeezed: Number(sq) || 0, layers: countLayers(store.items) };
  }
  if (!force && gcState.lastGcAt && at - gcState.lastGcAt < (Number(L.gcMinGapMs) || 6 * 3600_000)) {
    return { ok: true, ran: false, pressure: true, reason: 'gap', counted, max, squeezed: Number(sq) || 0 };
  }

  // D9 先诊断：把"现在是什么状况"写成一行，别让 GC 变成看不见的黑箱。
  const expiredObserve = store.items.filter((i) => normalizeLayer(i) === 'observe'
    && (Number(i.createdAt) || 0) && at - Number(i.createdAt) > (Number(L.observeTTLDays) || 14) * 86400000).length;
  const dupeFamilies = familyGroups(store.items.filter((i) => normalizeLayer(i) !== 'observe'), { threshold: Number(L.familySimilarity) || 0.35 })
    .filter((g) => g.items.length >= 2).length;
  const noInject = store.items.filter((i) => i.noInject === true).length;
  const diag = {
    at,
    reason: force ? 'manual' : 'pressure',
    counted, max,
    ratio: max ? Number((counted / max).toFixed(3)) : 0,
    squeezed: Number(sq) || 0,
    layers: countLayers(store.items),
    expiredObserve,
    dupeFamilies,
    noInject,
    note: counted >= Math.ceil(max * (Number(L.gcPressureRatio) || 0.8))
      ? '容量压力：先合并同族、清过期草稿，再按价值分淘汰'
      : '挤压压力：注入连续被预算裁，先合并同族减少重复条'
  };
  try {
    fs.mkdirSync(path.dirname(gcNotesPath(stateDir)), { recursive: true });
    fs.appendFileSync(gcNotesPath(stateDir), JSON.stringify(diag) + '\n', 'utf8');
    const all = fs.readFileSync(gcNotesPath(stateDir), 'utf8').split('\n').filter(Boolean);
    if (all.length > 500) fs.writeFileSync(gcNotesPath(stateDir), all.slice(-500).join('\n') + '\n', 'utf8');
  } catch { /* 诊断失败不阻断清理 */ }

  // 处方 1：合并同族（D6）
  let merge = { merged: 0, conflicts: 0, removed: 0 };
  try {
    const m = mergeExperiences(stateDir, { ecfg, at });
    if (m.ok) merge = { merged: m.merged || 0, conflicts: m.conflicts || 0, removed: m.removed || 0 };
  } catch { /* 合并失败继续下一步 */ }

  // 处方 2：过期草稿 + 仍过密则按价值分淘汰（都进归档）
  const fresh = loadExperiences(stateDir, ecfg);
  const ttl = (Number(L.observeTTLDays) || 14) * 86400000;
  const archive = [];
  let items = fresh.items.filter((i) => {
    if (normalizeLayer(i) === 'observe' && (Number(i.createdAt) || 0) && at - Number(i.createdAt) > ttl) {
      archive.push(i);
      return false;
    }
    return true;
  });
  const live = items.filter((i) => normalizeLayer(i) !== 'observe');
  const target = Math.max(1, Math.floor(max * Math.min(1, Number(L.gcPressureRatio) || 0.8)));
  let evicted = 0;
  if (live.length > target) {
    const imp = (i) => Number.isFinite(Number(i.importance)) ? Number(i.importance) : scoreImportance(i, { at });
    const sorted = [...live].sort((a, b) => imp(a) - imp(b));
    const drop = new Set(sorted.slice(0, live.length - target).map((i) => i.id));
    archive.push(...items.filter((i) => drop.has(i.id)));
    items = items.filter((i) => !drop.has(i.id));
    evicted = drop.size;
  }
  if (archive.length) archiveItems(stateDir, archive, { at, reason: 'gc', ecfg });
  fresh.items = items;
  const saved = persist(stateDir, fresh, ecfg, {
    action: 'gc', reason: diag.reason, evicted,
    merged: merge.merged, conflicts: merge.conflicts, expiredObserve: archive.length - evicted
  });
  if (!saved.ok) return saved;
  try {
    fs.writeFileSync(path.join(stateDir, 'experience', 'gc-state.json'), JSON.stringify({ lastGcAt: at, at, counted, max }) + '\n', 'utf8');
  } catch { /* 时间戳写失败最多多跑一次，不阻断 */ }
  return {
    ok: true, ran: true, reason: diag.reason,
    before: counted, after: items.filter((i) => normalizeLayer(i) !== 'observe').length,
    expiredObserve: archive.length - evicted, evicted,
    merged: merge.merged, conflicts: merge.conflicts,
    layers: countLayers(items), diagnosis: diag
  };
}

/**
 * 巡检入口：桥接每轮注入后调一次，按 metabolizeGapMs 节流（默认 30 分钟）。
 * 为什么不在 setInterval 里做：桥接进程重启频繁，定时器一重启就丢；
 * 挂在"每轮真的注入了"这个动作上，不注入了也就不巡检，天然不空转。
 */

// ── C-4 代谢/修订域惰性装配（首次调用时本模块顶层函数已就绪，避开 TDZ）──
let __metabolism = null;
function getMetabolism() {
  if (!__metabolism) __metabolism = createExperienceMetabolism({
    EXPERIENCE_DEFAULTS,
    historyPath,
    loadExperiences,
    norm,
    persist,
    proposalsPath,
    archiveItems,
    readArchive,
    promoteExperiences,
    countLayers,
    readGcNotes,
    gcExperiences,
  });
  return __metabolism;
}
export function maybeMetabolize(stateDir, opts) { return getMetabolism().maybeMetabolize(stateDir, opts); }
export function proposeRevise(stateDir, opts) { return getMetabolism().proposeRevise(stateDir, opts); }
export function applyRevise(stateDir, opts) { return getMetabolism().applyRevise(stateDir, opts); }
export function markExperienceNoInject(stateDir, opts) { return getMetabolism().markExperienceNoInject(stateDir, opts); }
export function metabolismSummary(stateDir, opts) { return getMetabolism().metabolismSummary(stateDir, opts); }
