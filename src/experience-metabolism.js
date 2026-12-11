// C-4 第一批：经验代谢/修订域（D 期三层代谢 + E 期主体性收尾）。
// 从 experience-lib.js 逐字节抽取，createExperienceMetabolism 工厂注入依赖。
import fs from 'node:fs';
import crypto from 'node:crypto';
import { detectViolation } from './policy.js';
import { readUsage } from './experience-feedback.js';
import { atomicWriteText as atomicWrite } from './shared-utils.js';

export const REVISE_TTL_MS = 30 * 60_000;

export function createExperienceMetabolism(deps) {
  const { EXPERIENCE_DEFAULTS, historyPath, loadExperiences, norm, persist, proposalsPath, archiveItems, readArchive, promoteExperiences, countLayers, readGcNotes, gcExperiences } = deps;

const METABOLIZE_AT = new Map();
function maybeMetabolize(stateDir, { ecfg = EXPERIENCE_DEFAULTS, at = Date.now() } = {}) {
  const L = ecfg.layers || EXPERIENCE_DEFAULTS.layers;
  if (ecfg.enabled === false || L.enabled === false) return { ok: true, skipped: 'off' };
  const prev = METABOLIZE_AT.get(stateDir) || 0;
  if (prev && at - prev < (Number(L.metabolizeGapMs) || 30 * 60_000)) return { ok: true, skipped: 'gap' };
  METABOLIZE_AT.set(stateDir, at);
  let usage = null;
  try { usage = readUsage(stateDir, { limit: 2000 }); } catch { usage = null; }
  let promote = null, gc = null;
  try { promote = promoteExperiences(stateDir, { ecfg, at, usageStats: usage }); } catch (e) { promote = { ok: false, error: String(e?.message ?? e) }; }
  try { gc = gcExperiences(stateDir, { ecfg, at, usageStats: usage }); } catch (e) { gc = { ok: false, error: String(e?.message ?? e) }; }
  return { ok: true, promote, gc };
}

/** E1：改写单据（30 分钟、一次性、绑对象、带 before/after）。 */

const REVISABLE = ['scene', 'action', 'outcome', 'evidence', 'when', 'tags'];

function loadProposals(stateDir) {
  try {
    const d = JSON.parse(fs.readFileSync(proposalsPath(stateDir), 'utf8'));
    return Array.isArray(d?.items) ? d.items : [];
  } catch {
    return [];
  }
}
function saveProposals(stateDir, items) {
  atomicWrite(proposalsPath(stateDir), JSON.stringify({ items: items.slice(-50), updatedAt: Date.now() }, null, 2) + '\n');
}

/**
 * 开一张改写单据。先看 diff、不落库——宿主确认后拿 proposalId 再过 applyRevise。
 * expectedText 是乐观锁：传了就必须要和当前 scene（或 scene|action）一致。
 */
function proposeRevise(stateDir, { id, patch = {}, expectedText = '', at = Date.now(), ecfg = EXPERIENCE_DEFAULTS } = {}) {
  if (ecfg.enabled === false) return { ok: false, error: '策略经验层现在是关着的。' };
  const store = loadExperiences(stateDir, ecfg);
  const item = store.items.find((i) => i.id === id);
  if (!item) return { ok: false, error: '没找到这条经验（id 可能过期了，先 再查一遍 查一遍）。' };
  const exp = String(expectedText || '').trim();
  if (exp && exp !== item.scene && exp !== `${item.scene}|${item.action}`) {
    return { ok: false, error: '这条经验已经变过了（和你给的原话对不上），重新查一遍再改。' };
  }
  const before = {
    scene: item.scene, action: item.action, outcome: item.outcome,
    evidence: String(item.evidence || ''), when: String(item.when || ''), tags: [...(item.tags || [])]
  };
  const after = { ...before };
  for (const f of REVISABLE) {
    if (patch[f] === undefined || patch[f] === null) continue;
    if (f === 'tags') {
      after.tags = (Array.isArray(patch.tags) ? patch.tags : [patch.tags]).map((t) => norm(t, 24)).filter(Boolean).slice(0, 6);
    } else if (f === 'outcome') {
      after.outcome = ['good', 'bad', 'neutral'].includes(patch.outcome) ? patch.outcome : before.outcome;
    } else if (f === 'when') {
      after.when = norm(patch.when, 80);
    } else if (f === 'evidence') {
      after.evidence = norm(patch.evidence, ecfg.maxEvidenceChars);
    } else {
      after[f] = norm(patch[f], ecfg.maxCharsPerField);
    }
  }
  if (!after.scene) return { ok: false, error: '场景不能改成空的。' };
  if (!after.action) return { ok: false, error: '做法不能改成空的。' };
  const v = detectViolation(`${after.scene}\n${after.action}\n${after.evidence}`);
  if (v.violated) return { ok: false, error: `这条改不了：${v.why}（命中了「${v.hit}」）。` };
  const diff = REVISABLE.filter((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f]));
  if (!diff.length) return { ok: false, error: '没改动任何字段。' };
  const prop = {
    id: crypto.randomBytes(6).toString('hex'),
    at, expiresAt: at + REVISE_TTL_MS, itemId: item.id, before, after, diff, used: false
  };
  const list = loadProposals(stateDir).filter((p) => !p.used && (Number(p.expiresAt) || 0) > at);
  saveProposals(stateDir, [...list, prop]);
  return { ok: true, proposalId: prop.id, expiresAt: prop.expiresAt, before, after, diff, itemId: item.id };
}

/** 兑现改写单据：一次性、过期作废、对象在这期间被改过也作废。 */
function applyRevise(stateDir, { proposalId, expectedText = '', at = Date.now(), ecfg = EXPERIENCE_DEFAULTS } = {}) {
  if (ecfg.enabled === false) return { ok: false, error: '策略经验层现在是关着的。' };
  const list = loadProposals(stateDir);
  const prop = list.find((p) => p.id === proposalId);
  if (!prop) return { ok: false, error: '没这张单据（可能已经用过，或者超过 30 分钟作废了）。' };
  if (prop.used) return { ok: false, error: '这张单据已经用过了——改一次就要重新开一张。' };
  if (at > (Number(prop.expiresAt) || 0)) return { ok: false, error: '单据过期了（30 分钟内有效），重新开一张。' };
  const store = loadExperiences(stateDir, ecfg);
  const item = store.items.find((i) => i.id === prop.itemId);
  if (!item) return { ok: false, error: '原来那条经验已经不在了。' };
  // 乐观锁：开单之后对象被别人改过，就作废这张单，防"按旧稿覆盖新稿"。
  if (item.scene !== prop.before.scene || item.action !== prop.before.action) {
    return { ok: false, error: '这条经验在开单后被改过，单据作废，重新开一张。' };
  }
  const exp = String(expectedText || '').trim();
  if (exp && exp !== item.scene && exp !== `${item.scene}|${item.action}`) {
    return { ok: false, error: '原话对不上（乐观锁没过），重新查一遍。' };
  }
  archiveItems(stateDir, [{ ...item, ...prop.before }], { at, reason: 'revise-before', ecfg });
  Object.assign(item, prop.after);
  item.revisedAt = at;
  item.conf = Math.min(1, Math.max(0.4, Number(item.conf) || 0.5) + 0.05);
  prop.used = true;
  prop.usedAt = at;
  saveProposals(stateDir, list);
  const saved = persist(stateDir, store, ecfg, {
    action: 'revise', id: item.id, proposalId: prop.id, before: prop.before, after: prop.after
  });
  return saved.ok
    ? { ok: true, id: item.id, before: prop.before, after: prop.after, total: store.items.length }
    : saved;
}

/**
 * E2：拒注入标记。宿主说"别再拿这个套我"时用：条目不删、可查，但召回不再看见。
 * 这是"降低召回"而不是"删除"（通用铁律 的铁律：让宿主忘 = 降低召回，不是删行）。
 */
function markExperienceNoInject(stateDir, { id, scene, noInject = true, reason = '', at = Date.now(), ecfg = EXPERIENCE_DEFAULTS } = {}) {
  if (ecfg.enabled === false) return { ok: false, error: '策略经验层现在是关着的。' };
  const store = loadExperiences(stateDir, ecfg);
  const item = id
    ? store.items.find((i) => i.id === id)
    : store.items.find((i) => i.scene === scene);
  if (!item) return { ok: false, error: '没找到这条经验。' };
  item.noInject = noInject !== false;
  item.noInjectAt = at;
  item.noInjectReason = norm(reason, 120);
  const saved = persist(stateDir, store, ecfg, {
    action: item.noInject ? 'no-inject' : 'no-inject-off',
    id: item.id, reason: item.noInjectReason
  });
  return saved.ok
    ? { ok: true, id: item.id, noInject: item.noInject, total: store.items.length }
    : saved;
}

/** E3/E4：控制台要的三计数 + 三层分布 + 归档 / GC 记录（全只读聚合）。 */
function metabolismSummary(stateDir, { ecfg = EXPERIENCE_DEFAULTS } = {}) {
  const store = loadExperiences(stateDir, ecfg);
  let usage = { byId: {} };
  try { usage = readUsage(stateDir, { limit: 2000 }); } catch { /* 没账本就按 0 算 */ }
  const byId = usage?.byId || {};
  let revised = 0;
  let discarded = 0;
  try {
    const lines = fs.readFileSync(historyPath(stateDir), 'utf8').split('\n').filter(Boolean);
    for (const ln of lines) {
      try {
        const r = JSON.parse(ln);
        if (r.action === 'revise') revised++;
        else if (r.action === 'no-inject') discarded++;
      } catch { /* 坏行跳过 */ }
    }
  } catch { /* 没历史就是 0 */ }
  const archived = readArchive(stateDir, { limit: 2000 }).count;
  const adopted = store.items.filter((i) => (Number(i.hitCount) || 0) > 0
    || (Number(byId[i.id]?.repeat) || 0) > 0).length;
  return {
    layers: countLayers(store.items),
    total: store.items.length,
    adopted,
    revised,
    discarded: discarded + archived,
    noInject: store.items.filter((i) => i.noInject === true).length,
    archived,
    gcRuns: readGcNotes(stateDir, { limit: 500 }).length,
    gcNotes: readGcNotes(stateDir, { limit: 3 }),
    usage: { repeat: usage.repeat || 0, bad: usage.bad || 0, silent: usage.silent || 0 }
  };
}

  return { maybeMetabolize, proposeRevise, applyRevise, markExperienceNoInject, metabolismSummary };
}
