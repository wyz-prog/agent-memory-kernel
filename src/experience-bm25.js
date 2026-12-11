// 零依赖 BM25（bigram 切词），给经验召回补第二条字面通道。
//
// 为什么需要：现在的召回只有「bigram 重合 ÷ 较小集合大小」这一种相似度，跨说法会漏
// （「他问我住哪」对不上「被问住址」）。BM25 用 IDF 压住高频词、用文档长度归一，
// 局部命中也算分，比纯重合率宽容。
//
// 为什么不用现成库：这个仓的纪律是 core 依赖只减不增（见 docs/ARCHITECTURE.md），
// 而 BM25 本身不到 80 行，自己写比引一个包更好审。
const K1 = 1.5;
const B = 0.75;

/** 中文按 bigram 切，英文/数字按词切，全部小写。 */
export function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const tokens = [];
  for (const w of s.match(/[a-z0-9]+/g) || []) tokens.push(w);
  const cjk = s.replace(/[^\u4e00-\u9fa5]+/g, ' ');
  for (const seg of cjk.split(/\s+/)) {
    if (!seg) continue;
    if (seg.length === 1) { tokens.push(seg); continue; }
    for (let i = 0; i < seg.length - 1; i++) tokens.push(seg.slice(i, i + 2));
  }
  return tokens;
}

/**
 * 建索引。docs: [{ id, text }]
 * 返回 { docs, df, avgLen, N }，是纯数据，可缓存也可丢弃。
 */
export function buildIndex(docs = []) {
  const list = [];
  const df = new Map();
  let totalLen = 0;
  for (const d of docs) {
    const tf = new Map();
    for (const t of tokenize(d.text)) tf.set(t, (tf.get(t) || 0) + 1);
    const len = [...tf.values()].reduce((a, b) => a + b, 0);
    totalLen += len;
    list.push({ id: d.id, tf, len });
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  }
  return { docs: list, df, avgLen: list.length ? totalLen / list.length : 0, N: list.length };
}

/**
 * 打分。返回 Map<id, rawScore>；raw 是未归一的 BM25 分。
 * 归一化交给调用方（不同查询的绝对值不可比）。
 */
export function score(index, query) {
  const out = new Map();
  if (!index || !index.N) return out;
  const q = tokenize(query);
  if (!q.length) return out;
  const uniq = new Set(q);
  for (const d of index.docs) {
    let s = 0;
    for (const t of uniq) {
      const f = d.tf.get(t);
      if (!f) continue;
      const df = index.df.get(t) || 0;
      const idf = Math.log(1 + (index.N - df + 0.5) / (df + 0.5));
      const norm = 1 - B + B * (d.len / (index.avgLen || 1));
      s += idf * ((f * (K1 + 1)) / (f + K1 * norm));
    }
    if (s > 0) out.set(d.id, s);
  }
  return out;
}

/**
 * 一步到位：给 items 和 query，返回 Map<id, 0~1 归一分>。
 * 归一口径：除以本次查询的最高分（相对分，够用于排序与闸门）。
 */
export function rank(items, query, { getText = (it) => `${it.scene || ''} ${(it.tags || []).join(' ')}` } = {}) {
  const docs = (items || []).filter(Boolean).map((it) => ({ id: it.id, text: getText(it) }));
  const raw = score(buildIndex(docs), query);
  let max = 0;
  for (const v of raw.values()) if (v > max) max = v;
  const out = new Map();
  if (max <= 0) return out;
  for (const [id, v] of raw) out.set(id, v / max);
  return out;
}