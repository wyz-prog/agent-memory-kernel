// 记忆面板（2026-12-11 晚，可观测短板）——把散在四个账本里的数，收成一张能判死的表。
//
// 为什么要有这一层：
//   之前 inject-stats 记"这轮注入了多少字"、usage 记"后来对没对上"，但没人把它们
//   摆在一起看。结果是"记忆到底有没有用"这个问题只能靠翻文件回答，属于有数据、没指标。
//   社区（LangSmith / Mem0 的 observability 口径、Anthropic 的记忆评测文）把可观测拆成
//   两个必答项：① 命中率（召回的东西有多少真的被用上）② 主动查询率（agent 自己想
//   起来查记忆的比例）。前者我们靠 usage 的三个信号能算，后者此前**根本没有分母**。
//
// 本地优先级（第一版只做能直接判死的，不做画图）：
//   coverage    注入覆盖率 = 有命中的唤醒轮 / 总唤醒轮
//   conversion  复查命中率 = repeat / (repeat + bad + silent)
//   proactive   主动查询率 = 宿主自己调 再查一遍 的次数 / 百轮唤醒
//   semantic    语义通道可用率 / 降级次数 / 向量覆盖
//   safety      锁超时、观测截断这类"静默降级"的出现次数
//
// 边界：纯读本地账本，零模型调用、零网络；任何一项读不到就记 0，不抛异常。

import fs from 'node:fs';
import path from 'node:path';
import { readJsonl } from './shared-utils.js';

function expDir(stateDir) {
  return path.join(stateDir, 'experience');
}

/** 每次召回记一行：谁发起的（inject=唤醒注入 / tool=宿主自己查）、召回几条、走没走语义。 */
export function recallLogPath(stateDir) {
  return path.join(expDir(stateDir), 'recall.jsonl');
}

export function recordRecall(stateDir, entry = {}, { keep = 2000 } = {}) {
  try {
    const file = recallLogPath(stateDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = {
      at: Number(entry.at) || Date.now(),
      via: entry.via === 'inject' ? 'inject' : 'tool',
      n: Number(entry.n) || 0,
      sem: entry.sem === true,
      degrade: entry.degrade === true,
      // vec = 带向量的条目数，items = 库里总条目数。**分开记**：面板里现算覆盖率，
      // 否则一旦把"条数"当"比例"，就会出现 12800% 这种数。
      vec: Number(entry.vec) || 0,
      items: Number(entry.items) || 0,
      qlen: Number(entry.qlen) || 0,
      // 零命中兜底（2026-12-12，ADR-0023）：这一条不是字面/语义按正常门槛命中的，
      // 是"一条都没召回时垫的那一条"。必须单记，否则注入覆盖率会虚高，
      // 也看不出"兜底给的这条后来有用没用"。
      fb: entry.fallback === true,
      // 降级原因（2026-12-12，ADR-0025）：压了查询超时后降级率会涨，
      // 要能分清"我们主动放弃（timeout）"和"接口坏了（error）"，否则没法判断门槛是否该松。
      dw: entry.degradeWhy || '',
      // 检索耗时（2026-12-12）：Zep 把 p95 延迟当一等指标，我们以前只有"召回几条"没有"花了多久"。
      // 单位毫秒，0 表示这次没量（老账本的行都是 0，统计时按有值的样本算分位）。
      ms: Math.max(0, Math.round(Number(entry.ms) || 0))
    };
    fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const max = Math.max(200, Number(keep) || 2000);
    if (lines.length > max) fs.writeFileSync(file, lines.slice(-max).join('\n') + '\n', 'utf8');
    return { ok: true };
  } catch {
    return { ok: false }; // 观测失败不影响召回
  }
}

function pct(a, b) {
  return b ? Number((a / b).toFixed(3)) : null;
}

/** 分位数（最近邻取值，不插值）。空数组回 null——"没量"和"量出来是 0"必须分开。 */
function quantile(sorted, q) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * q)));
  return sorted[idx];
}

/**
 * 成本侧汇总（2026-12-12）。
 * - 延迟：注入侧（含 embed 网络调用）与主动查询侧分开报，p50/p95 各一份。
 * - 上下文 token：按注入字符数估算，汉字≈1 token（宁高勿低，用来防"每轮塞一大段还自我感觉良好"）。
 */
function latencyOf(recall, inject) {
  const ms = (rows) => rows.map((r) => Number(r?.ms) || 0).filter((v) => v > 0).sort((a, b) => a - b);
  const pick = (rows) => {
    const arr = ms(rows);
    return { n: arr.length, p50: quantile(arr, 0.5), p95: quantile(arr, 0.95), max: arr.length ? arr[arr.length - 1] : null };
  };
  const tokensPerRound = inject.length
    ? Math.round(inject.reduce((a, r) => a + (Number(r?.expChars) || 0), 0) / inject.length)
    : 0;
  return {
    inject: pick(recall.filter((r) => r.via === 'inject')),
    tool: pick(recall.filter((r) => r.via === 'tool')),
    tokensPerRound,
    // 预算上限也折成 token，方便和实测并排看（注入侧本来就按字符封顶）。
    tokensBudget: null
  };
}

/**
 * 汇总面板。所有字段都能直接判死，不做修饰。
 * @param {string} stateDir
 * @param {{window?:number, ecfg?:object}} [opt] window = 看最近多少轮（默认全部，账本本身有界）
 */
export function memoryMetrics(stateDir, { window = 500, ecfg = {}, trust = null, reuse = null } = {}) {
  const w = Math.max(20, Number(window) || 500);
  const inject = readJsonl(path.join(expDir(stateDir), 'inject-stats.jsonl'), { limit: w });
  const usage = readJsonl(path.join(expDir(stateDir), 'usage.jsonl'), { limit: 4000 });
  const recall = readJsonl(recallLogPath(stateDir), { limit: 4000 });
  const nudges = readJsonl(path.join(expDir(stateDir), 'recall-nudge.jsonl'), { limit: 2000 });

  // ── 注入侧（分母：唤醒轮）──────────────────────────────────────────
  let rounds = 0; let hitRounds = 0; let overBudget = 0; let squeezed = 0;
  for (const r of inject) {
    rounds++;
    if ((Number(r?.expHits) || 0) > 0) hitRounds++;
    if (r?.overBudget) overBudget++;
    if (r?.squeezed) squeezed++;
  }
  const avgChars = rounds
    ? Math.round(inject.reduce((a, r) => a + (Number(r?.expChars) || 0), 0) / rounds)
    : 0;

  // ── 回流侧（分母：有效判定 = repeat + bad + silent）─────────────────
  // 2026-12-12 口径修正：bad 分严格/宽松两种。只有"否定词落在与注入场景同题的上下文里"
  // （strict=true）才算判错；其余是"群里有人随口说了句不对/又来了"，留着留痕但不进判错率。
  // 老账本行没有 strict 字段（写在口径修正前，也没存原话、无法重判），一律按宽松处理。
  let repeat = 0; let bad = 0; let silent = 0;
  let badLoose = 0;
  const byId = {};
  for (const r of usage) {
    const ids = Array.isArray(r?.ids) ? r.ids : [];
    if (r?.signal === 'repeat') repeat++;
    else if (r?.signal === 'bad') {
      if (r.strict === true) bad++; else badLoose++;
    } else if (r?.signal === 'silent') silent++;
    else continue;
    for (const id of ids) {
      const cur = byId[id] || { repeat: 0, bad: 0, silent: 0 };
      cur[r.signal]++;
      byId[id] = cur;
    }
  }
  const judged = repeat + bad + silent;

  // ── 主动查询侧（分母仍是唤醒轮，这样两个率能直接比）────────────────
  const toolCalls = recall.filter((r) => r.via === 'tool');
  const toolHits = toolCalls.filter((r) => (Number(r.n) || 0) > 0).length;
  const injectCalls = recall.filter((r) => r.via === 'inject');

  // 回流只覆盖"注入过"的轮次；主动查询那部分 2026-12-12 补上了（recall-use.jsonl，
  // 由调用方算好传进来，理由同上：这个模块只报数，不去依赖 recall-usage 模块）。
  const perHundred = rounds ? Number(((toolCalls.length / rounds) * 100).toFixed(1)) : 0;

  // ── 提示侧（2026-12-11 晚）：提了"可以现查"，宿主真的去查了吗 ────────────
  // 只认 15 分钟内的查询：提示过夜再查不能算这条提示的功劳。
  // 2026-12-12：账本里开始混进 fired:false 的抑制行（cue 命中但被冷却/日上限/概率挡掉）。
  // 它们**不是提示**，是分母——有分母才谈得上"该查的场合宿主查没查"，否则 0 次永远判不出对错。
  const nudgeFired = nudges.filter((n) => n?.fired !== false);
  const WINDOW = 15 * 60 * 1000;
  let converted = 0;
  for (const n of nudgeFired) {
    const at = Number(n?.at) || 0;
    if (!at) continue;
    if (toolCalls.some((r) => { const t = Number(r?.at) || 0; return t >= at && t - at <= WINDOW; })) converted++;
  }

  const top = Object.entries(byId)
    .map(([id, s]) => ({ id, ...s, score: s.repeat - s.bad }))
    .sort((a, b) => b.score - a.score || b.repeat - a.repeat)
    .slice(0, 5);

  // ── 成本侧（2026-12-12）：Zep 把"p95 延迟"和"上下文 token"当一等指标，我们以前两个都没量。
  // 延迟只取有 ms 的样本（老账本行与未改的调用点都是 0，不能当 0 毫秒混进分位数里）。
  const cost = latencyOf(recall, inject);
  cost.tokensBudget = Number(ecfg?.injectMaxChars) || null;

  return {
    at: Date.now(),
    window: w,
    inject: {
      rounds, hitRounds, coverage: pct(hitRounds, rounds), avgChars, overBudget, squeezed,
      // 兜底注入（ADR-0023）：正常门槛一条没进、靠"最接近那条"垫上的次数。
      // 单列出来才能回答"覆盖率涨的那几个点是真命中还是垫出来的"。
      // 来源是 recall.jsonl（语义召回每次一行），不是 inject-stats——后者记的是"最后注进去几条"，
      // 分不清那条是门槛命中还是垫的。
      fallback: recall.filter((r) => r?.via === 'inject' && r?.fb === true).length
    },
    usage: {
      repeat, bad, silent, judged, badLoose,
      // 主指标：召回里真被用上的比例。把 silent 放进分母是刻意的——
      // 只算 repeat/(repeat+bad) 会把"库里的东西多数没人用"这件事藏起来。
      conversion: pct(repeat, judged),
      wrongRate: pct(bad, judged)
    },
    proactive: {
      calls: toolCalls.length, hitCalls: toolHits,
      hitRate: pct(toolHits, toolCalls.length),
      perHundredRounds: perHundred,
      // 查回来的东西有没有用上（批次级 + 条目级），由调用方从 recall-use 账本算好传入。
      reuse: reuse || null,
      ratio: toolCalls.length + injectCalls.length
        ? pct(toolCalls.length, toolCalls.length + injectCalls.length)
        : null
    },
    nudge: {
      fired: nudgeFired.length,
      converted,
      rate: pct(converted, nudgeFired.length),
      // 分母：cue 命中（出现了"该现查"的场面）的总次数，含被节流挡掉的。
      eligible: nudges.length,
      suppressed: nudges.length - nudgeFired.length
    },
    semantic: {
      injectCalls: injectCalls.length,
      withSem: injectCalls.filter((r) => r.sem).length,
      degraded: injectCalls.filter((r) => r.degrade).length,
      // 降级分因（ADR-0025）：timeout = 我们主动放弃（压了查询超时），error = 接口真坏。
      degradedByTimeout: injectCalls.filter((r) => r.degrade && r.dw === 'timeout').length,
      degradedByError: injectCalls.filter((r) => r.degrade && r.dw === 'error').length,
      vectorCoverage: (() => {
        const vec = injectCalls.reduce((a, r) => a + (Number(r.vec) || 0), 0);
        const items = injectCalls.reduce((a, r) => a + (Number(r.items) || 0), 0);
        return items ? Number(Math.min(1, vec / items).toFixed(3)) : null;
      })(),
      vectorCount: injectCalls.length ? Number(injectCalls[injectCalls.length - 1].vec) || 0 : 0
    },
    // 改库前信任复核（2026-12-12）：队列里堆了多少、多少条被降过级。
    // 由调用方算好传进来 —— 这个模块只负责"报数"，不该反过来依赖 trust 模块。
    trust,
    // 成本侧（2026-12-12）：注入/主动查询两侧的 p50·p95 延迟 + 每轮注入 token 估算。
    cost,
    top
  };
}

/** 阈值告警：只报能动手的，不报"可以更好"。 */
export function healthOf(m, { ecfg = {} } = {}) {
  const alerts = [];
  const add = (level, code, msg) => alerts.push({ level, code, msg });

  if (m.inject.rounds < 20) {
    add('info', 'sample-thin', `样本只有 ${m.inject.rounds} 轮，率值先别当真`);
  }
  const conv = m.usage.conversion;
  // 判据要挑"能被复现"的样本：repeat 与 bad 都是"这条经验真的又碰上了场景"，
  // silent 只是"没再碰上"。我们的经验全是技术排障场景，日常对话基本不复现，
  // silent 天然占大头——拿它当分母，命中率会结构性为 0，久了没人看告警（alert fatigue）。
  const recurring = m.usage.repeat + m.usage.bad;
  // 只有"确实复现过至少 3 次"时，命中率才有统计意义；0 次复现是另一条信息（no-recurrence），
  // 由 high-wrong 单独报"判错多"，不在这里重复喊同一件事。
  if (m.usage.repeat >= 3 && recurring >= 8 && conv !== null && conv < 0.25) {
    add('warn', 'low-conversion', `复查命中率 ${(conv * 100).toFixed(1)}%，注入的多数没派上用场`);
  }
  if (m.usage.repeat === 0 && m.usage.judged >= 20) {
    add('info', 'no-recurrence', `样本里 0 次场景复现（silent ${m.usage.silent}/${m.usage.judged}）——经验场景与日常对话不重叠，命中率这条暂时不能当主指标`);
  }
  // 兜底占比（ADR-0023）：如果"命中"里多数是垫出来的，说明正常门槛对真实对话几乎无效，
  // 覆盖率那个数就成了假繁荣。样本够 20 轮命中才判。
  if (m.inject.hitRounds >= 20 && m.inject.fallback / Math.max(1, m.inject.hitRounds) > 0.5) {
    add('warn', 'fallback-heavy', `注入命中里 ${m.inject.fallback}/${m.inject.hitRounds} 是零命中兜底——正常门槛对真实对话几乎没命中，该看场景表述而不是继续垫`);
  } else if (m.inject.fallback > 0) {
    add('info', 'fallback-used', `兜底垫了 ${m.inject.fallback} 轮（命中 ${m.inject.hitRounds} 轮里的少数）——正常门槛仍是主力`);
  }
  if (m.usage.judged >= 20 && m.usage.wrongRate !== null && m.usage.wrongRate > 0.2) {
    add('warn', 'high-wrong', `判错率 ${(m.usage.wrongRate * 100).toFixed(1)}%，召回时机有问题`);
  }
  // 宽松口径的 bad 只做留痕：以前拿它算判错率，结果是"群里有人说句不对"就算宿主错，
  // 22.9% 那条警报就是这么来的（2026-12-12 查明，11 条没有一条与注入条目同题）。
  if (m.usage.badLoose > 0) {
    add('info', 'loose-negation', `另有 ${m.usage.badLoose} 条口水否定（不对/又来了，但跟注入条目不同题）——只留痕，不计入判错率`);
  }
  // 主动查询（2026-12-12 口径修正）：以前只要有 50 轮就判"宿主一次没查过"=warn。
  // 但分母从来没记过——上线一天提示账本 0 行，谁也说不清是"宿主不肯查"还是"根本没这种场合"。
  // 现在只认"出现过该现查的场面"（nudge.eligible）才判；一场面都没有时降成 info，明说没量到。
  if (m.inject.rounds >= 50 && m.proactive.calls === 0) {
    if (m.nudge.eligible >= 10) {
      add('warn', 'no-proactive', `该现查的场面出现 ${m.nudge.eligible} 次，宿主一次都没查过（再查一遍 0 次）`);
    } else {
      add('info', 'no-occasion', `这 ${m.inject.rounds} 轮里没量到"该现查"的场面（提示账本 ${m.nudge.eligible} 行）——主动查询 0 次是没机会，不是不肯查`);
    }
  }
  if (m.inject.rounds >= 50 && m.proactive.perHundredRounds < 1 && m.proactive.calls > 0) {
    add('info', 'low-proactive', `主动查询 ${m.proactive.perHundredRounds} 次/百轮，偏低（场面 ${m.nudge.eligible} 次）`);
  }
  // 提示了却一次没查：说明"提示"没有变成动作，得换触发条件或换措辞，不是加更多提示。
  if (m.nudge.fired >= 10 && m.nudge.converted === 0) {
    add('warn', 'nudge-ignored', `提醒宿主现查 ${m.nudge.fired} 次，一次都没去查（转化率 0）`);
  } else if (m.nudge.fired >= 10 && m.nudge.rate !== null && m.nudge.rate < 0.2) {
    add('info', 'nudge-low', `现查提示转化率 ${(m.nudge.rate * 100).toFixed(0)}%（${m.nudge.converted}/${m.nudge.fired}）`);
  }
  if (m.semantic.injectCalls >= 20 && m.semantic.degraded / Math.max(1, m.semantic.injectCalls) > 0.1) {
    const t = m.semantic.degradedByTimeout;
    const e = m.semantic.degradedByError;
    const why = t > e
      ? `其中 ${t} 次是我们主动超时放弃（查询超时），不是接口坏了`
      : `其中 ${e} 次是接口真错`;
    add('warn', 'semantic-degrade', `语义通道降级 ${m.semantic.degraded} 次，占注入轮 >10%——${why}`);
  }
  // 主动查询的「用上了」（2026-12-12）：查得勤不等于查得有用。样本够 5 批才判。
  const ru = m.proactive?.reuse;
  if (ru && (ru.withIds ?? 0) >= 5 && ru.batchRate !== null && ru.batchRate < 0.15) {
    add('warn', 'recall-unused', `主动查询给了 ${ru.withIds} 批经验，只有 ${ru.batchesUsed} 批后来被用上——召回选得不准`);
  } else if (ru && (ru.withIds ?? 0) >= 5 && ru.empty >= (ru.withIds ?? 0)) {
    add('info', 'recall-empty', `主动查询空手 ${ru.empty} 次（给过结果的 ${ru.withIds} 次）——宿主查的词和库里场景对不上`);
  }
  // 信任复核队列：堆着没人处理才算问题；刚堆几小时不用喊。
  if (m.trust?.pending >= 3 && (m.trust.days ?? 0) >= 7) {
    add('warn', 'trust-queue-aging', `信任复核队列 ${m.trust.pending} 条待处理，最老一条 ${m.trust.days} 天——低信任经验在等裁决`);
  } else if (m.trust?.pending > 0) {
    add('info', 'trust-queue', `信任复核队列 ${m.trust.pending} 条待处理（最老 ${m.trust.days ?? 0} 天）`);
  }
  if (m.inject.overBudget > 0) {
    add('info', 'over-budget', `${m.inject.overBudget} 轮注入超预算被压`);
  }
  // 延迟（2026-12-12）：注入链路的 p95 是用户能感知的那一段（唤醒 → 拼进提示词）。
  // 300ms 是个保守线：超过它说明 embed 调用或库扫描在拖回复首字，不是"可以更好"而是"该查"。
  const p95 = m.cost?.inject?.p95;
  if ((m.cost?.inject?.n ?? 0) >= 20 && p95 !== null && p95 > 300) {
    add('warn', 'slow-recall', `注入侧召回 p95 ${p95}ms（样本 ${m.cost.inject.n}），首字延迟会被它拖`);
  }
  // 上下文成本：每轮注入的 token 估算，超过预算一半要提醒（预算封顶不等于不贵）。
  const tok = m.cost?.tokensPerRound ?? 0;
  const budget = m.cost?.tokensBudget ?? 0;
  if (budget > 0 && tok > budget * 0.5) {
    add('info', 'heavy-inject', `每轮注入约 ${tok} token，已过半预算（${budget}）`);
  }
  const ecfgOn = ecfg?.enabled !== false;
  if (!ecfgOn) add('warn', 'disabled', '经验层被配置关掉了');

  const worst = alerts.some((a) => a.level === 'warn') ? 'warn' : alerts.length ? 'info' : 'ok';
  return { level: worst, alerts };
}

/** 给人看的一段（控制台/终端共用一套措辞，避免两处说法不一致）。 */
function fmtMs(part) {
  if (!part || !part.n) return '没量（n=0）';
  return `p50 ${part.p50}ms / p95 ${part.p95}ms（n ${part.n}）`;
}

export function formatMetrics(m, h) {
  const p = (v) => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);
  const lines = [
    `唤醒轮 ${m.inject.rounds} · 注入覆盖率 ${p(m.inject.coverage)} · 平均注入 ${m.inject.avgChars} 字${m.inject.fallback ? ` · 其中兜底 ${m.inject.fallback} 轮` : ''}`,
    `复查命中率 ${p(m.usage.conversion)}（repeat ${m.usage.repeat} / bad ${m.usage.bad} / silent ${m.usage.silent}）${m.usage.badLoose ? ` · 另有口水否定 ${m.usage.badLoose} 条不计` : ''}`,
    `主动查询 ${m.proactive.calls} 次（${m.proactive.perHundredRounds}/百轮，命中率 ${p(m.proactive.hitRate)}）`,
    ...(m.proactive.reuse
      ? [`召回后用上 ${m.proactive.reuse.batchesUsed ?? 0}/${m.proactive.reuse.withIds ?? 0} 批（批次 ${p(m.proactive.reuse.batchRate)} · 条目 ${p(m.proactive.reuse.itemRate)} · 空手 ${m.proactive.reuse.empty ?? 0} 次）`]
      : []),
    `现查提示 ${m.nudge.fired} 次 · 真去查 ${m.nudge.converted} 次（转化 ${p(m.nudge.rate)}）${m.nudge.suppressed ? ` · 另有 ${m.nudge.suppressed} 次场面被节流挡下（共 ${m.nudge.eligible} 次）` : ''}`,
    `语义通道：降级 ${m.semantic.degraded} 次${m.semantic.degradedByTimeout ? `（超时 ${m.semantic.degradedByTimeout}${m.semantic.degradedByError ? ` / 错 ${m.semantic.degradedByError}` : ''}）` : ''} · 向量覆盖 ${p(m.semantic.vectorCoverage)}`,
    // 成本侧（2026-12-12）：延迟与上下文成本是 Zep 的一等指标，没量就别吹"生产可用"。
    ...(m.cost
      ? [`成本：注入侧 ${fmtMs(m.cost.inject)} · 主动查 ${fmtMs(m.cost.tool)} · 每轮注入 ≈${m.cost.tokensPerRound} token${m.cost.tokensBudget ? `（预算 ${m.cost.tokensBudget}）` : ''}`]
      : []),
    // 没传就不印 —— 内核侧调用方不给这段，屏上不该凭空多一行 0。
    ...(m.trust
      ? [`信任复核：待处理 ${m.trust.pending ?? 0} 条 · 降级 ${m.trust.demoted ?? 0} 条（账本 ${m.trust.total ?? 0} 行）`]
      : []),
    `健康：${h.level === 'ok' ? '正常' : h.level}`
  ];
  for (const a of h.alerts) lines.push(`  · [${a.level}] ${a.msg}`);
  return lines.join('\n');
}

export function _paths(stateDir) {
  return {
    inject: path.join(expDir(stateDir), 'inject-stats.jsonl'),
    usage: path.join(expDir(stateDir), 'usage.jsonl'),
    recall: recallLogPath(stateDir)
  };
}