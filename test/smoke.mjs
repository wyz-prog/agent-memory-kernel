// 冒烟：证明这个包在**没有任何私人文件**的前提下，能独立走完
// 写入 → 召回 → 组块 → 容量/统计 → 策略钩子 → 代谢，并且包里不含私料。
// 跑法：node test/smoke.mjs   （或 npm test）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const M = await import('../src/index.js');
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-kernel-'));
const ok = (s) => console.log(`  ✓ ${s}`);

// 1. 写入三条互不相似的（相似的会被查重自动并掉，那属于另一个用例）
const add = (scene, action, outcome) => M.addExperience(stateDir, { scene, action, outcome });
assert.equal(add('有人问我家住哪条街', '只说同城，不报街道', 'positive').ok, true);
assert.equal(add('被要求发语音', '先问对方要不要，再决定', 'positive').ok, true);
assert.equal(add('群里有人抬杠', '不接话，转去问别人', 'negative').ok, true);
ok('三条写入成功');

const list = M.listExperiences(stateDir, { limit: 50 });
assert.equal(list.length, 3, `库里应有 3 条，实际 ${list.length}`);
ok('列表 3 条');

// 2. 召回 + 组块
const hits = M.recallExperiences(stateDir, '他问我住哪');
assert.ok(hits.length >= 1, '应至少召回一条');
ok(`召回 ${hits.length} 条`);

const block = M.buildExperienceBlock(hits, { budgetChars: 400 });
assert.equal(typeof block, 'string');
assert.ok(block.length > 0);
ok(`组块 ${block.length} 字`);

// 3. 容量与注入统计
const cap = M.effectiveMaxItems(stateDir);
assert.ok(Number.isFinite(cap), '容量应是有限值');
M.recordInjectStat(stateDir, { total: 3, kept: 2, dropped: 1, chars: 120, budget: 400 });
const stats = M.readInjectStats(stateDir, { limit: 5 });
assert.ok(Number(stats.count) >= 1, '注入统计应能读回');
ok(`容量 ${cap}，统计 ${stats.count} 条`);

// 4. 策略钩子可注入：设了底线之后，踩线的经验写不进去
M.setPolicy((text) => (/不能记/.test(text) ? { violated: true, why: '测试底线', hit: '不能记' } : { violated: false }));
const denied = M.addExperience(stateDir, { scene: '这条不能记', action: '试着写', outcome: 'neutral' });
assert.equal(denied.ok, false, '踩线的经验应被拒');
ok('注入的策略能拦住踩线内容');
M.setPolicy(null);
const allowAgain = M.addExperience(stateDir, { scene: '恢复默认策略后', action: '可以写', outcome: 'neutral' });
assert.equal(allowAgain.ok, true, '撤掉策略后应恢复放行');
ok('撤掉策略后恢复放行');

// 5. 来源信任：外部来源只能是草稿，不许冒充"想清楚的做法"
const web = M.addExperience(stateDir, {
  scene: '网页上说要先夸再提要求',
  action: '照着做',
  outcome: 'neutral',
  source: { kind: 'web', ref: 'https://example.com/x' }
});
assert.equal(web.ok, true);
assert.equal(web.item.layer, 'observe', '低信任来源应被降进 observe');
assert.equal(web.item.source.trust, 0.3);
const asUser = M.addExperience(stateDir, { scene: '被要求发语音', action: '先问要不要', outcome: 'good', source: { kind: 'user' } });
assert.equal(asUser.item.layer, 'strategy');
ok('来源信任：web→只当草稿，user→可进 strategy');

// 5.5 BM25 通道存在且可单独调用
assert.equal(typeof M.bm25Rank, 'function');
assert.ok(M.bm25Rank([{ id: 'a', scene: '别人问我住址', tags: [] }], '打听住址').get('a') > 0);
ok('BM25 通道可单独调用');

// 5.5 作用域：专属条目不串到别的调用方，global 与老条目照旧放行
assert.equal(M.normalizeScope(undefined), 'global');
assert.equal(M.normalizeScope('  agent:other  '), 'agent:other');
const scoped = M.addExperience(stateDir, {
  scene: '别人半夜发牢骚要不要立刻回',
  action: '先夸一句再把话头递回去',
  outcome: 'good',
  scope: 'agent:demo'
});
assert.equal(scoped.ok, true);
const seenByOther = M.recallExperiences(stateDir, '半夜发牢骚要不要立刻回', { limit: 10, scope: 'agent:other' })
  .some((i) => i.id === scoped.item.id);
const seenBySelf = M.recallExperiences(stateDir, '半夜发牢骚要不要立刻回', { limit: 10, scope: 'agent:demo' })
  .some((i) => i.id === scoped.item.id);
assert.equal(seenByOther, false);
assert.equal(seenBySelf, true);
ok('作用域：专属条目只给同名调用方，global 照旧放行');

// 5.6 语义通道：默认 embedder 返回 null（本包不绑厂商），必须老实降级为字面召回
assert.equal(typeof M.SEMANTIC_DEFAULTS, 'object');
const litOnly = M.recallExperiences(stateDir, '半夜发牢骚要不要立刻回', { limit: 5 });
const semDegraded = await M.semanticRecall(stateDir, '半夜发牢骚要不要立刻回', { limit: 5 });
assert.deepEqual(semDegraded.map((i) => i.id), litOnly.map((i) => i.id));
ok('语义通道在没有 embedder 时与字面召回完全一致（不绑厂商、静默降级）');

// 5.7 记忆面板：空库不许炸，率值必须是 null（0 会被误读成"算过且为零"）
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-kernel-empty-'));
const mm = M.memoryMetrics(emptyDir);
assert.equal(mm.inject.rounds, 0);
assert.equal(mm.inject.coverage, null);
assert.equal(mm.usage.conversion, null);
assert.equal(M.healthOf(mm).level, 'info');
// 埋点也不许炸：没有 experience/ 目录时写一次召回应当静默返回
assert.equal(typeof M.recordRecall(emptyDir, { via: 'tool', n: 1 }).ok, 'boolean');
ok('记忆面板：空库返回 null 率值、埋点静默不炸');

// 5.8 现查提示：只在"没注入 + 翻旧账"时开口，关掉就一个字不提
const nudgeCfg = { experience: { recallNudge: { minGapMs: 60_000 } } };
const said = M.recallNudge({ stateDir: emptyDir, key: 'k1', recent: '上次说的那件事', hits: 0, cfg: nudgeCfg });
assert.ok(said.length > 0, '没注入 + 翻旧账 → 应提一句');
assert.equal(M.recallNudge({ stateDir: emptyDir, key: 'k2', recent: '上次说的那件事', hits: 2, cfg: nudgeCfg }), '');
assert.equal(M.recallNudge({ stateDir: emptyDir, key: 'k3', recent: '刚才那个笑话', hits: 0, cfg: nudgeCfg }), '');
ok('现查提示：命中过不提、当下指代不提');

// 6. 代谢不应炸（没有配置时不空转、直接返回）
const mb = await M.maybeMetabolize(stateDir, {});
assert.equal(typeof mb.ok, 'boolean');
ok(`代谢返回 ok=${mb.ok}`);

// 6. 边界：src/ 里不许出现私料关键词，也不许 import 回原项目的私人模块
const pkgRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const banned = ['identity/', 'roles/', 'knowledge-base', 'qq_learn', 'qq_memory', 'dsh-fish', '小吉'];
const leakPath = /[A-Za-z]:[\\/]Users[\\/]|\.dsh[\\/]/;
const badImports = ['constitution-lib', 'bailian-api', 'persona-manager', 'bridge.js'];
const hitsBad = [];
for (const f of fs.readdirSync(path.join(pkgRoot, 'src'))) {
  const text = fs.readFileSync(path.join(pkgRoot, 'src', f), 'utf8');
  for (const b of banned) if (text.includes(b)) hitsBad.push(`src/${f} → ${b}`);
  if (leakPath.test(text)) hitsBad.push(`src/${f} → 本机路径/宿主项目名`);
  const importLines = text.split('\n').filter((l) => /^\s*import\s/.test(l));
  for (const l of importLines) for (const b of badImports) if (l.includes(b)) hitsBad.push(`src/${f} → import ${b}`);
}
assert.deepEqual(hitsBad, [], `src/ 里不该出现私料或私人模块：${hitsBad.join('; ')}`);
ok('src/ 无私料关键词、无私人模块依赖');

fs.rmSync(stateDir, { recursive: true, force: true });
console.log('\n冒烟通过：内核可脱离原项目独立运行。');