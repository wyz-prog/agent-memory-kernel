// 经验库「精炼 + 回滚」域：把"语义相近、结论相同"的经验聚成一条代表条目，
// 写盘前快照原库（refine-backup-<ts>.json），出问题能一键回滚。
//
// 2026-12-11 从 experience-lib.js 第 961~1119 行**整体搬出**（逐字节，逻辑一行没改）。
// 依赖用工厂注入而不是 import 回去：import 回 experience-lib 会形成
// experience-lib ⇄ experience-refine 的环，正是 docs/adr/0004 要拦的那种依赖方向。
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteText as atomicWrite } from './shared-utils.js';

export function createExperienceRefine(deps) {
  const { EXPERIENCE_DEFAULTS, loadExperiences, bigrams, overlapScore, normalizeLayer, persist, mergeTags } = deps;
function refineDir(stateDir) {
  return path.join(stateDir, 'experience');
}
function refineBackupPath(stateDir, at) {
  return path.join(refineDir(stateDir), `refine-backup-${at}.json`);
}

function refineExperiences(stateDir, { ecfg = EXPERIENCE_DEFAULTS, at = Date.now(), dryRun = false } = {}) {
  if (ecfg.enabled === false) return { ok: false, error: '策略经验层现在是关着的。' };
  const store = loadExperiences(stateDir, ecfg);
  const items = Array.isArray(store.items) ? store.items : [];
  if (items.length < 2) {
    return { ok: true, dryRun, before: items.length, after: items.length, mergedClusters: 0, removedCount: 0, clusters: [], note: '经验太少（不足 2 条），没有可精炼的。' };
  }
  const sim = Number(ecfg?.refineSimilarity);
  const threshold = Number.isFinite(sim) && sim > 0 ? sim : EXPERIENCE_DEFAULTS.refineSimilarity;

  // 贪心聚类：先处理命中多/权重高的，保证每个簇的代表条是"最有分量的那条"。
  const order = items.slice().sort((a, b) => {
    const ha = Number(a.hitCount) || 0, hb = Number(b.hitCount) || 0;
    if (hb !== ha) return hb - ha;
    return (Number(b.weight) || 0) - (Number(a.weight) || 0);
  });

  const clusters = [];
  // 相似度分两截算（2026-12-12）：场景是否同一件事，权重 0.7；做法措辞是否一致，权重 0.3。
  // 以前把 scene+action 拼成一串直接比，问题有两个：动作字多就把比例带偏（"同一场景不同做法"
  // 也会被并），而动作里的英文参数名被整词化以后又让真正的改写对不上号。分开算更贴近本意。
  const pairSim = (a, b) => 0.7 * overlapScore(bigrams(a.scene || ''), bigrams(b.scene || ''))
    + 0.3 * overlapScore(bigrams(a.action || ''), bigrams(b.action || ''));
  for (const it of order) {
    let placed = false;
    for (const c of clusters) {
      // 只在同层合并：observe 草稿交给 promoteExperiences 升级，不在这里被 strategy 吞并。
      if (normalizeLayer(c.rep) !== normalizeLayer(it)) continue;
      if (c.rep.outcome !== it.outcome) continue; // 结论不同的绝不合并
      const s = pairSim(it, c.rep);
      if (s >= threshold) { c.members.push(it); c.sims.push(Number(s.toFixed(2))); placed = true; break; }
    }
    if (!placed) clusters.push({ rep: it, members: [it], sims: [] });
  }

  const mergeable = clusters.filter((c) => c.members.length >= 2);
  const report = mergeable.map((c) => ({
    rep: { id: c.rep.id, scene: c.rep.scene, action: c.rep.action, outcome: c.rep.outcome },
    members: c.members.map((m) => ({ id: m.id, scene: m.scene, action: m.action, hitCount: Number(m.hitCount) || 0 })),
    minSim: c.sims.length ? Math.min(...c.sims) : null,
    maxSim: c.sims.length ? Math.max(...c.sims) : null
  }));

  if (!mergeable.length) {
    return { ok: true, dryRun, before: items.length, after: items.length, mergedClusters: 0, removedCount: 0, clusters: [], threshold, note: `没有相似度 >= ${threshold} 且结论相同的可合并经验。` };
  }

  // 构造合并结果：未参与合并的原样保留；每个簇产出一条代表条。
  const mergedIds = new Set();
  for (const c of mergeable) for (const m of c.members) mergedIds.add(m.id);
  const newItems = items.filter((i) => !mergedIds.has(i.id));

  for (const c of mergeable) {
    const ms = c.members;
    const bestEvidence = ms.map((m) => (typeof m.evidence === 'string' ? m.evidence : ''))
      .sort((x, y) => y.length - x.length)[0] || '';
    const mergedTags = ms.reduce((acc, m) => mergeTags(acc, m.tags), []);
    const rep = c.rep;
    newItems.push({
      ...rep,
      hitCount: ms.reduce((sum, m) => sum + (Number(m.hitCount) || 0), 0),
      weight: Math.max(...ms.map((m) => Number(m.weight) || 0)),
      evidence: bestEvidence || rep.evidence || '',
      tags: mergedTags,
      lastUsedAt: Math.max(...ms.map((m) => Number(m.lastUsedAt) || 0)) || rep.lastUsedAt,
      createdAt: Math.min(...ms.map((m) => Number(m.createdAt) || Infinity)) || rep.createdAt,
      refinedFrom: ms.map((m) => m.id)
    });
  }

  const before = items.length;
  const after = newItems.length;
  const snapshotName = `refine-backup-${at}.json`;

  if (dryRun) {
    return { ok: true, dryRun: true, before, after, mergedClusters: mergeable.length, removedCount: before - after, clusters: report, threshold };
  }

  // 写盘前快照原库全量，回滚即恢复。
  try {
    atomicWrite(refineBackupPath(stateDir, at), JSON.stringify({ version: 1, updatedAt: at, items }, null, 2) + '\n');
  } catch (error) {
    return { ok: false, error: `精炼前快照失败，未改动任何经验：${error?.message ?? error}` };
  }

  store.items = newItems;
  const saved = persist(stateDir, store, ecfg, { action: 'refine', mergedClusters: mergeable.length, removed: before - after, backup: snapshotName });
  if (!saved.ok) return saved;
  return { ok: true, dryRun: false, before, after, mergedClusters: mergeable.length, removedCount: before - after, clusters: report, backup: snapshotName, threshold };
}

/** 列出可回滚的精炼备份（按时间倒序）。 */
function listRefineBackups(stateDir) {
  let names = [];
  try { names = fs.readdirSync(refineDir(stateDir)); } catch { return []; }
  const out = [];
  for (const name of names) {
    const m = /^refine-backup-(\d+)\.json$/.exec(name);
    if (!m) continue;
    const full = path.join(refineDir(stateDir), name);
    let size = 0, total = 0;
    try { size = fs.statSync(full).size; } catch { /* 跳过 */ }
    try { const d = JSON.parse(fs.readFileSync(full, 'utf8')); total = Array.isArray(d?.items) ? d.items.length : 0; } catch { /* 损坏的备份也列出来，但 total 为 0 */ }
    out.push({ name, at: Number(m[1]), size, total });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** 用某个精炼备份恢复经验库。回滚前先把当前库也快照一次，防止"回滚错了回不去"。 */
function rollbackRefine(stateDir, backupName, { ecfg = EXPERIENCE_DEFAULTS, at = Date.now() } = {}) {
  if (ecfg.enabled === false) return { ok: false, error: '策略经验层现在是关着的。' };
  // 防路径穿越：只允许纯文件名且形如 refine-backup-<数字>.json。
  if (typeof backupName !== 'string' || path.basename(backupName) !== backupName || !/^refine-backup-\d+\.json$/.test(backupName)) {
    return { ok: false, error: '备份文件名不合法。' };
  }
  const full = path.join(refineDir(stateDir), backupName);
  let snap;
  try { snap = JSON.parse(fs.readFileSync(full, 'utf8')); }
  catch { return { ok: false, error: '备份文件读不到或已损坏。' }; }
  const items = Array.isArray(snap?.items) ? snap.items : null;
  if (!items) return { ok: false, error: '备份内容不是有效的经验库。' };

  let safetyBackup = '';
  try {
    const cur = loadExperiences(stateDir, ecfg);
    let safetyAt = at;
    if (`refine-backup-${safetyAt}.json` === backupName) safetyAt = at + 1;
    safetyBackup = `refine-backup-${safetyAt}.json`;
    atomicWrite(refineBackupPath(stateDir, safetyAt), JSON.stringify({ version: 1, updatedAt: safetyAt, items: cur.items }, null, 2) + '\n');
  } catch { /* 快照失败不阻塞回滚，但返回值里 safetyBackup 为空，调用方可提示 */ }

  const store = { version: 1, updatedAt: at, items };
  const saved = persist(stateDir, store, ecfg, { action: 'rollback', fromBackup: backupName, safetyBackup });
  return saved.ok
    ? { ok: true, total: items.length, fromBackup: backupName, safetyBackup }
    : saved;
}

// ══════════════════════════════════════════════════════════════════════════
// D 期 · 三层代谢（2026-12-06）：归档 / 升级 / 冲突合并 / 压力 GC
// E 期 · 主体性收尾：改写单据（revise）/ 拒注入标记（no-inject）
//
// 全部纯本地计算，不新增模型调用。写盘只经 persist（带 history 快照），淘汰只进 archive。
// ══════════════════════════════════════════════════════════════════════════

  return { refineExperiences, listRefineBackups, rollbackRefine };
}
