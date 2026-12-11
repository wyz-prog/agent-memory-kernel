# 入库边界：这个包永远不放什么

判据一句话：**换成另一个人来装，他能不能凭这个包里的东西跑起来？** 能的东西留下，只有你才有的东西一个都不留。

## 一、禁止进入（Archived 也不行）

| 类别 | 具体 | 理由 |
|---|---|---|
| 人格 | `identity/`、`roles/`、人格预设、语气与禁忌表 | 私人资产，且带出来就是"把一个人复制走" |
| 案例 | `knowledge-base/`、聊天复盘、真实对话摘录 | 里面是真人真事，脱敏也不该外流 |
| 凭据 | `config.json`、token、ak/sk、cookie、端口与内网地址 | 泄一次不可逆 |
| 底线判断 | `constitution-lib.js` 里的具体条款 | 已替换成 `policy.js` 空壳，由宿主注入 |
| 厂商绑定 | 具体 embedding 服务的 key/endpoint/模型名 | 已替换成 `embedder.js` 空壳 |

## 二、当前包内清单（可以带走）

```
src/shared-utils.js         文件读写 / 原子写 / 数值钳制的通用小工具
src/experience-feedback.js  用法反馈：这条经验被注入后有没有起作用
src/experience-refine.js    精炼合并 + 快照回滚
src/experience-metabolism.js 代谢：升级 / 归档 / 压力 GC / 改写单据
src/experience-lib.js       主体：写入、查重、召回、组块、容量、评分、语义审计
src/policy.js               策略钩子空壳（默认放行）
src/embedder.js             嵌入钩子空壳（默认降级）+ 纯数学 cosine
src/index.js                门面
```

## 三、自动核验

`test/smoke.mjs` 第 6 步会扫 `src/`：

- 关键词：`identity/`、`roles/`、`knowledge-base`、`qq_learn`、`qq_memory`、`dsh-fish`、`小吉`
- 路径泄漏：任何 `X:\Users\<名字>` 或 `.dsh\` 形式的本机绝对路径
- 依赖：`constitution-lib`、`bailian-api`、`persona-manager`、`bridge.js`

命中任何一条，测试直接红。**这条判据比人工看一遍可靠**：以后谁顺手复制一个文件进来，跑一次测试就知道。

## 四、已知代价（不装作没有）

1. **现在是复制，不是依赖**。原项目仍用自己的 `src/experience-lib.js`，两边会分叉。真接线之前，改任何一边都要手动同步另一边。
2. **没有 CI**。这个包只有一条冒烟测试，跑在本地。
3. **精炼在数据少时不触发**：写入期查重（阈值 0.72）比精炼（0.55）更激进，所以库小的时候精炼基本无事可做——这是原设计，不是 bug，但容易被误解成"精炼坏了"。
4. **语义审计默认关闭**：不注入 embedder 时只做字面重合判定，跨说法（"住哪" vs "哪的人"）会漏。要开就得自己接一个 embedding。