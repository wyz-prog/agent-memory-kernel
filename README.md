# memory-kernel（工作名，未定正式名）

一个可移植的「经验 / 记忆」内核：写入、查重、召回、注入组块、容量与统计、精炼合并、快照回滚、代谢与 GC。

从一个自用的 IM 桥接项目里抽出来，**只抽机制，不带私料**：没有人格设定、没有案例库、没有账号、没有凭据、没有云厂商绑定。

## 它解决什么问题

Agent 每次对话都是新的，但"上次那么干过、结果是坏的"这件事应该留下来。这个内核负责：

1. **记下来**：一条经验 = 场景 / 做法 / 结果 / 证据，带标签、置信度、权重、层级（observe / candidate / strategy）。
2. **别重复**：写入时语义查重，写进去之后还能定期精炼合并，矛盾的不合、结论不同的不合。
3. **能想起来**：给一句话，按字面重合（默认）或语义（注入 embedder 后）召回，按预算拼成一段可注入的文本。
4. **不撑爆**：容量、衰减、分层、超预算时按重要性裁，并留下观测（每轮注入多少字、有没有顶到预算）。
5. **能反悔**：精炼前自动快照，出问题一条命令回滚。

## 用法

```js
import {
  addExperience, recallExperiences, buildExperienceBlock, setPolicy,
} from 'memory-kernel';

const stateDir = './data/bot-state';   // 状态就是几个 JSON/JSONL，放哪你决定

addExperience(stateDir, {
  scene: '有人问我家住哪条街',
  action: '只说同城，不报街道',
  outcome: 'positive',
  evidence: '我说"同城，远着呢"，对方换话题了',
});

const hits = recallExperiences(stateDir, '他问我住哪');
const block = buildExperienceBlock(hits, { budgetChars: 800 });
// block 直接拼进提示词即可
```

## 它覆盖记忆架构的哪一层

一个完整的 agent 记忆通常分两半：**存储**（全部历史、固定档案、关系事实、滚动摘要、经验、偏好、技能）和**注入**（每轮塞进上下文的那一小块）。这个包只管其中**一层**：

| 层 | 归谁 | 说明 |
|---|---|---|
| 全量归档 / 固定档案 / 关系事实 | 宿主 | 格式与生命周期各家不同，且常含隐私 |
| 滚动摘要 | 宿主 | 依赖你自己的压缩策略 |
| **经验（本包）** | **这里** | 只关心「遇到什么场面 → 怎么做 → 结果好不好」 |
| 偏好 / 性情 / 技能 | 可扩展 | 机制与本包同构，但语义贴人设，暂不并入 |
| 注入预算与拼装 | 宿主 + 本包 | 预算边界由宿主定，本包负责按预算裁并留观测 |

包内「三层」指的是经验条目自己的成长阶梯：`observe`（只是看到）→ `candidate`（值得试）→ `strategy`（想清楚了，可复用）。**这不是记忆分层**，别和上面那张表混。

## 两个必须由你注入的东西

| 钩子 | 默认 | 为什么不在包里 |
|---|---|---|
| `setPolicy(fn)` | 全部放行 | "什么不能记"是宿主的底线，不是通用库的判断 |
| `embedder`（按调用传） | `null`，自动降级成字面重合 | 不绑任何一家 embedding 服务 |

```js
import { setPolicy } from 'memory-kernel/policy';
setPolicy((text) => /不能记的事/.test(text)
  ? { violated: true, why: '踩了底线', hit: '不能记的事' }
  : { violated: false });
```

## 状态目录长什么样

```
<stateDir>/
  experiences.json        # 经验库本体
  experience-history.jsonl# 每次写入的历史快照（可回滚）
  experience/
    capacity.json         # 容量水位
    inject-stats.jsonl    # 每轮注入观测
    refine-backup-<ts>.json
    archive.jsonl         # 淘汰进这儿，不直接删
```

## 跑测试

```
node test/smoke.mjs
```

覆盖：写入 → 列表 → 召回 → 组块 → 容量/统计 → 策略钩子 → 代谢，并断言 `src/` 里没有私料关键词、没有私人模块依赖。

## 现状

- `private: true`，**没有发布到 npm**，也没有公开仓库。
- 与原项目是**复制关系**，尚未接线（原项目还在用自己的 `src/experience-lib.js`）。接线前两边会各自演进，改一边要记得另一边——这是已知代价，见 `BOUNDARY.md`。