// 嵌入钩子（可注入）。
//
// 原实现走某家云厂商的 embedding 接口（key、endpoint、模型名都在私人配置里）。
// 这个包不绑任何厂商：默认 bailianEmbed 返回 null，语义审计那一层自动降级成
// 字面重合（bigram）判定——这是原代码里已有的降级路径，不是这里新造的。
//
// 想开语义审计就自己注入，签名与返回值照下面 embed() 的约定：
//   await auditGroundingSemantic(stateDir, transcript, {
//     embedder: async ({ model, input, dimensions, timeoutMs }) => ({ vectors: [[...], ...] }),
//   });
// 返回 { vectors } 时要求 vectors.length === input.length，否则按失败降级。

export async function bailianEmbed() {
  return null;
}

// 余弦相似度：纯数学，和厂商无关，所以留在包里。
export function cosine(a = [], b = []) {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i += 1) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}