// 语义召回通道（2026-12-11）
//
// 病因：准入一直是 bigram 独裁，换说法就漏（「住哪」对不上「住址」）。
// 自建基准把这点量出来了：Recall@5 只有 66.5%，漏的全是跨措辞。
// BM25 救不了同义（没有共同 bigram 就没有信号），唯一正解是向量。
//
// 设计上刻意做小的三件事：
//   1. **不动准入语义**：向量只在"余弦高到能单独放行"时才通过 admitExtra 放行，
//      否则只参与排序（rankBoost）。旧调用方不传这两个参数，判据一个字都不变。
//   2. **向量落盘缓存**：条目向量按 (id, 场景哈希) 缓存，句子没改就不重算；
//      一次维护最多算 maxPerRun 条，避免把接口打爆。
//   3. **失败即降级**：没 key、超时、接口 5xx、返回维度不对——一律返回 null，
//      调用方退回纯字面召回。语义是"加分项"，不是"生死线"。
//
// 与内核包的关系：这里只依赖 embedder 注入（内核里是 embedder.js 的 bailianEmbed），
// 换任何 OpenAI 兼容的 embedding 服务都行。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { bailianEmbed, cosine } from './embedder.js';
import { recallExperiences, EXPERIENCE_DEFAULTS } from './experience-lib.js';
import { recordRecall } from './experience-metrics.js';

export const SEMANTIC_DEFAULTS = {
  enabled: true,
  model: 'text-embedding-v4',
  dim: 512,
  // 余弦达到它才"单独放行"（bigram 判 0 也能被召回）。宁严勿宽：
  // 宽了会把不相干的经验硬塞进提示词，比不召回更糟。
  admitGate: 0.55,
  // 参与排序的权重上限：cos * weight 加进 score（score 的主项是 sim*0.6）。
  weight: 0.25,
  timeoutMs: 1500,
  // 查询侧单独的超时（2026-12-12，ADR-0025）：唤醒时这一步的耗时**直接加在首字上**，
  // 实测 p50 158ms / p95 411ms，把面板的 slow-recall 线（p95 300ms）一直顶红。
  // 批量建向量可以慢（一次几十条、在后台补），查询不行——超时就退回字面，
  // 少一轮语义只是排序略差，拖慢首字是每句都能感觉到的。
  queryTimeoutMs: 280,
  maxPerRun: 64,
  batch: 10
};

function vectorsPath(stateDir) {
  return path.join(stateDir, 'experience', 'vectors.json');
}

export function readVectorCache(stateDir) {
  try {
    const d = JSON.parse(fs.readFileSync(vectorsPath(stateDir), 'utf8'));
    if (!d || typeof d !== 'object' || !d.items) return { model: '', dim: 0, items: {} };
    return d;
  } catch {
    return { model: '', dim: 0, items: {} };
  }
}

function writeVectorCache(stateDir, cache) {
  try {
    fs.mkdirSync(path.join(stateDir, 'experience'), { recursive: true });
    const tmp = `${vectorsPath(stateDir)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache), 'utf8');
    fs.renameSync(tmp, vectorsPath(stateDir));
    return true;
  } catch {
    return false;
  }
}

const hashText = (s) => crypto.createHash('sha1').update(String(s || ''), 'utf8').digest('hex').slice(0, 16);

// 场景 + 动作都进向量：只嵌场景，"怎么做"的信息就丢了，而经验的价值一半在怎么做。
function itemText(it) {
  return `${it.scene || ''}｜${it.action || ''}`;
}

/**
 * 维护条目向量：只补"缺的"和"场景变了的"，一次最多 maxPerRun 条。
 * @returns {Promise<{ok:boolean, added:number, pending:number, error?:string}>}
 */
export async function syncItemVectors(stateDir, { items = null, sem = SEMANTIC_DEFAULTS, log = () => {}, embed = bailianEmbed } = {}) {
  if (sem.enabled === false) return { ok: true, added: 0, pending: 0 };
  const cache = readVectorCache(stateDir);
  if (cache.model && cache.model !== sem.model) { cache.items = {}; cache.dim = 0; } // 换模型 = 旧向量作废

  let live = items;
  if (!live) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(stateDir, 'experience', 'policy.json'), 'utf8'));
      live = Array.isArray(d.items) ? d.items : [];
    } catch {
      live = [];
    }
  }

  const need = [];
  const seen = new Set();
  for (const it of live) {
    if (!it?.id) continue;
    seen.add(it.id);
    const h = hashText(itemText(it));
    const cur = cache.items[it.id];
    if (cur && cur.h === h && Array.isArray(cur.v) && cur.v.length === sem.dim) continue;
    need.push({ id: it.id, h, text: itemText(it) });
  }
  // 清掉已删除条目，避免缓存无限长大
  for (const id of Object.keys(cache.items)) if (!seen.has(id)) delete cache.items[id];

  if (!need.length) {
    cache.model = sem.model; cache.dim = sem.dim;
    writeVectorCache(stateDir, cache);
    return { ok: true, added: 0, pending: 0 };
  }

  const slice = need.slice(0, Math.max(1, sem.maxPerRun));
  let added = 0;
  for (let i = 0; i < slice.length; i += sem.batch) {
    const group = slice.slice(i, i + sem.batch);
    const r = await embed({
      input: group.map((g) => g.text),
      model: sem.model,
      dimensions: sem.dim,
      timeoutMs: sem.timeoutMs,
      log
    });
    if (!r || !Array.isArray(r.vectors)) return { ok: false, added, pending: need.length - added, error: '向量接口失败' };
    group.forEach((g, k) => {
      const v = r.vectors[k];
      if (Array.isArray(v) && v.length === sem.dim) {
        cache.items[g.id] = { h: g.h, v: v.map((x) => Math.round(x * 1e5) / 1e5) };
        added++;
      }
    });
  }
  cache.model = sem.model; cache.dim = sem.dim;
  writeVectorCache(stateDir, cache);
  return { ok: true, added, pending: need.length - added };
}

// 查询向量：内存里留最近 64 条，同一句话不重复算（同一轮里可能被召回两次）。
const queryCache = new Map();
export function _clearQueryCache() { queryCache.clear(); }

async function embedQuery(text, sem, log, embed = bailianEmbed) {
  const h = hashText(text);
  if (queryCache.has(h)) return queryCache.get(h);
  const r = await embed({ input: [text], model: sem.model, dimensions: sem.dim, timeoutMs: sem.queryTimeoutMs ?? sem.timeoutMs, log });
  const v = r?.vectors?.[0];
  if (!Array.isArray(v) || v.length !== sem.dim) return null;
  queryCache.set(h, v);
  if (queryCache.size > 64) queryCache.delete(queryCache.keys().next().value);
  return v;
}

/**
 * 带语义的召回：先算语义，再交给 recallExperiences 做最终打分。
 * 语义只提供两样东西——排序加成（rankBoost）与"余弦足够高时单独放行"（admitExtra）。
 * 任何一步失败都退回纯字面召回，绝不让注入整段消失。
 *
 * @returns {Promise<Array>} 与 recallExperiences 同形状（带 _score）
 */
export async function semanticRecall(stateDir, queryText, { ecfg = EXPERIENCE_DEFAULTS, limit, scope, sem = SEMANTIC_DEFAULTS, log = () => {}, embed = bailianEmbed, warm = true, trace = true } = {}) {
  const t0 = Date.now();
  let mode = { sem: false, degrade: false, vec: 0, items: 0 };
  const finish = (list) => {
    // 面板埋点（2026-12-11 晚）：注入侧每次召回记一行，语义是否真跑了、降没降级、
    // 库里有几成条目带向量——这三个数是"语义通道有没有在干活"的唯一证据。
    // vec / items 分开记：覆盖率必须在面板里现算，别把"条数"当"比例"。
    // ms 记的是整条链路的耗时（含 embed 网络调用），这才是真正加在唤醒上的延迟（2026-12-12）。
    // trace=false（2026-12-12，ADR-0023）：基准/脚本调召回时不许写线上账本。
    // 踩过一次：跑 `memory-abs-bench --sem` 的 44 次召回全进了 recall.jsonl，
    // 把注入 p95 拉到 497ms，面板立刻多了条假告警——账本是线上行为的证据，不是跑分的草稿纸。
    if (trace) {
      try { recordRecall(stateDir, { via: 'inject', n: list.length, qlen: String(queryText || '').length, ms: Date.now() - t0, ...mode }); } catch { /* 观测不影响注入 */ }
    }
    return list;
  };
  const literal = recallExperiences(stateDir, queryText, { ecfg, limit, scope });
  if (sem.enabled === false || !String(queryText || '').trim()) return finish(literal);
  try {
    const cache = readVectorCache(stateDir);
    // 向量保温：库里有条目还没算向量时，顺手补一批（不 await，不给这轮回复加延迟）。
    // 放在这里而不是放在 bridge，是为了让 bridge 只留一行接线——它是巨石，能不加就不加。
    if (warm) void syncItemVectors(stateDir, { sem, log, embed }).catch(() => {});
    mode.vec = Object.keys(cache.items).length;

    // 候选池是"库里所有条目"，不只看字面命中的那些——否则换说法永远进不来。
    const pool = [];
    try {
      const d = JSON.parse(fs.readFileSync(path.join(stateDir, 'experience', 'policy.json'), 'utf8'));
      if (Array.isArray(d.items)) pool.push(...d.items);
    } catch { mode.degrade = true; return finish(literal); }
    mode.items = pool.length;

    if (!cache.model || cache.model !== sem.model || !Object.keys(cache.items).length) {
      mode.degrade = true;
      return finish(literal);
    }

    const qv = await embedQuery(String(queryText), sem, log, embed);
    if (!qv) { mode.degrade = true; return finish(literal); }
    mode.sem = true;

    const boost = new Map();
    const admit = new Set();
    let best = 0;
    let bestId = '';
    for (const it of pool) {
      const cur = cache.items[it.id];
      if (!cur || !Array.isArray(cur.v) || cur.v.length !== qv.length) continue;
      if (cur.h !== hashText(itemText(it))) continue; // 场景改过、向量还没重算 → 不信
      const c = cosine(qv, cur.v);
      if (!(c > 0)) continue;
      if (c > best) { best = c; bestId = it.id; }
      boost.set(it.id, c * sem.weight);
      if (c >= sem.admitGate) admit.add(it.id);
    }
    if (!boost.size) { mode.degrade = true; return finish(literal); }
    const hit = recallExperiences(stateDir, queryText, { ecfg, limit, scope, rankBoost: boost, admitExtra: admit });
    if (hit.length) return finish(hit);
    // 零命中兜底（2026-12-12，ADR-0023）：字面与语义都没进来时，把"最接近的那一条"
    // 单独放行。门槛 fallbackGate 低于 admitGate，因为这里只给 1 条、且是"完全没有"时的
    // 最后一块垫子——宁可给宿主一条弱相关的,也不要整段空白让宿主凭上下文硬答。
    // 关法：config.experience.fallbackEnabled = false（或 fallbackGate 调到 0.9 等于没用）。
    if (ecfg?.fallbackEnabled !== false && bestId && best >= Number(ecfg?.fallbackGate ?? 0.45)) {
      const fb = recallExperiences(stateDir, queryText, { ecfg, limit: 1, scope, admitExtra: new Set([bestId]) });
      if (fb.length) {
        mode.fallback = true;
        mode.fbCos = Number(best.toFixed(3));
        return finish(fb);
      }
    }
    return finish(hit);
  } catch (e) {
    log(`[语义召回] 降级为字面召回：${e?.message ?? e}`);
    mode.degrade = true;
    // 区分"超时"与"真错"（2026-12-12，ADR-0025）：压了查询超时之后，
    // 降级率一定会涨一点，必须能看出涨的是主动放弃还是接口坏了，否则没法调门槛。
    mode.degradeWhy = /abort|timeout|timed out/i.test(String(e?.name || '') + String(e?.message || '')) ? 'timeout' : 'error';
    return finish(literal);
  }
}