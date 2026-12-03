# 代码审查指南

> 目的：让 reviewer 在 1–2 小时内判断这份实现能不能公开。
> 本文只回答三个问题：**代码量、逻辑设计、该重点看哪里**。
> 路径均以仓库根为基准；行号为撰文时统计，代码调整后可能偏移 ±10 行。
> 审查对象：`dsh-recmem@0.1.0`，18 个源文件 / 约 2100 行 + 11 个测试文件 / 1129 行。

---

## 0. 一分钟摘要

| 项 | 值 |
|---|---|
| 运行时依赖 | **0 个**（内置模型 + ONNX wasm 运行时，全部在包内） |
| 构建依赖 | 2 个：`zod`（schema）、`@deepseek-ai/schemastery`（Config），均与 DSH 内置版本一致 |
| 源码 | 18 文件 / 1903 行（其中 DSH 适配层 520 行，纯逻辑 1383 行） |
| 测试 | 80 个用例 / 1129 行，全绿 |
| 数据落盘 | `~/.dsh/storages/memory_recmem/`（per-record） |
| 分发体积 | 37.7 MB（模型 23.9 MB + wasm 14.8 MB） |

**一句话判断**：算法是论文的简化实现（缺 merge-first 与 raw 召回），工程上是完整可运行的；风险不在代码，在**体积/许可证/命名归属**这三件发布层面的事。

---

## 1. 代码量分解

### 1.1 源码（1730 行）

| 文件 | 行 | 职责 | 复杂度 |
|---|---:|---|---|
| `index.js` | 12 | 入口：解析 DSH 的 `defineDomain`，注入 `wire()` | 极低 |
| `src/plugin.js` | 508 | **DSH 适配层**：boot、命令、工具、事件监听、agent 生命周期、清理 | 中（集中了所有 DSH API 调用） |
| `src/memory/engine.js` | 343 | **核心编排**：摄取→门控→巩固（含合并）→召回→摘要 | 高（建议重点审） |
| `src/store.js` | 195 | domain 封装：键映射、缓存、设置、版本清理 | 中 |
| `src/memory/turns.js` | 119 | 来源过滤、样板剥离、回合重建 | 中 |
| `src/embed/tokenizer.js` | 113 | BERT WordPiece（自实现，无第三方） | 中 |
| `src/memory/prompts.js` | 111 | 5 个 prompt + JSON 强校验 | 低（但**校验逻辑值得审**） |
| `src/domain.js` | 100 | zod schema + domain 定义 | 低 |
| `src/embed/local-onnx.js` | 64 | 加载内置模型与 wasm 运行时 | 低 |
| `src/memory/render.js` | 52 | 摘要/注入/召回渲染与预算裁剪 | 低 |
| `src/util.js` | 52 | 哈希、安全键、JSON 抠取 | 低 |
| `src/config.js` | 49 | schemastery 配置 | 低 |
| `src/embed/lexical.js` | 47 | 零依赖兜底向量 | 低 |
| `src/memory/mode.js` | 40 | 开关状态折叠（纯函数） | 低 |
| `src/embed/index.js` | 28 | provider 选择与降级 | 低 |
| `src/memory/gate.js` | 24 | 相似度筛选（纯函数） | 极低 |
| `src/vec.js` | 18 | Float32 ↔ base64 | 极低 |

**分层结论**：DSH 强耦合只有 495 行（`index.js` + `plugin.js`），其余 1235 行不 import 任何 DSH 包，因此可以被 `node:test` 完整覆盖。这是这份实现最重要的可维护性决定。

### 1.2 测试（1129 行 / 80 用例）

| 文件 | 行 | 覆盖 |
|---|---:|---|
| `wiring.test.js` | 278 | 用假 ctx 跑完整 `wire()`：命令、工具、section、事件摄取、key 合法性、静默开关 |
| `turns.test.js` | 161 | 来源 kind 过滤、样板剥离、回合重建、未闭合尾巴 |
| `engine.test.js` | 226 | 端到端：幂等、门控、巩固、合并版本链、失败保全、冷却、召回、raw 开关、项目停用、统计 |
| `helpers/fake.js` | 125 | 内存 domain / 关键词 embedder / 脚本化 LLM |
| `local-onnx.test.js` | 64 | **真实模型**：512 维、归一化、语义区分、Rust/Go 不等价 |
| `mode.test.js` | 61 | 开关折叠与纯函数不变量 |
| `prompts.test.js` | 47 | 畸形 JSON 的 8 种形态 |
| `render.test.js` | 46 | 摘要上限、注入标记完整、召回格式 |
| `tokenizer.test.js` | 37 | 小写化修复、CJK、截断 |
| `lexical.test.js` | 30 | 兜底向量确定性 |
| `gate.test.js` | 29 | 阈值边界与排序 |

---

## 2. 逻辑设计

### 2.1 数据流

```
session/event
  turn/start          → 开缓冲
  user/message        → isUserAuthored? → stripHarnessMetadata → 缓冲
  assistant/message   → 缓冲
  turn/end            → engine.ingestTurn()
                          │
                          ├─ embed（ingestMaxTokens=256）
                          ├─ store.putTurn()            ← 原始回合先落盘（永不删）
                          ├─ 门控：同 workspace 未巩固回合的余弦
                          │     └─ 相似数 ≥ countThreshold → 异步 consolidate
                          │            ├─ LLM：episodes（1–3 条）
                          │            ├─ 校验 → 写 episodic 节点
                          │            ├─ LLM：facts（每条 episode 一次）
                          │            ├─ 校验 → 写 semantic 节点
                          │            └─ 标记 cluster 已巩固
                          └─ 返回（不阻塞对话）

agent/created
  ├─ agent.ctx.systemPrompt.section  → 每次组装取 digestSync()（同步、不落历史）
  └─ （可选）agent/pre-step          → 检索后注入带标记的消息（默认关）

/memory /remember
  └─ command/run 由 DSH 写入日志 → projection 折叠出 mode
```

### 2.2 六个设计决策（以及为什么）

| # | 决策 | 理由 | 代码 |
|---|---|---|---|
| 1 | 开关状态**只**来自会话日志的 `command/run` | 重放/fork/重装都正确；配置与插件存储都会漂 | `mode.js` 全文 |
| 2 | 记忆池按**工作目录**隔离 | 跨会话复用的自然边界；避免项目串味 | `plugin.js:53` `workspaceOf` |
| 3 | 只收 `source.kind === 'user'` | DSH 每回合追加 4+ 条注入消息；标签不稳定、kind 是 schema 契约 | `turns.js:38` |
| 4 | 常驻摘要走 system prompt，逐轮注入默认关 | 注入会永久留在会话历史；论文自己也承认短对话打不过全量上下文 | `plugin.js:415`、`render.js` |
| 5 | 巩固用 `ctx.llm` 跟随当前模型 | 零额外密钥；只在门控命中时调用 | `plugin.js:75` `createLlm` |
| 6 | 内置模型与推理，无外部依赖 | 装完即用、离线、无 key | `local-onnx.js`、`runtime/` |

### 2.3 与论文的关系（**发布时必须写清**）

| 论文机制 | 本实现 | 说明 |
|---|---|---|
| L1 潜意识（只 embedding，不调 LLM） | ✅ | `turns` 表 |
| 复发门控（θ_sim / θ_count） | ✅ | `gate.js` + `engine.js:82`，阈值 0.62（实测标定） |
| L2 情景叙事 | ✅ | `consolidate()` |
| L3 语义精炼 | ✅ | `buildSemanticPrompt` |
| **merge-first（先合并再新建）** | ❌ **未实现** | schema 有 `supersededBy` 字段预留，逻辑没写 |
| **三路检索（raw 10 / epi 5 / sem 10）** | ⚠️ 部分 | `recall()` 只查节点，**不查原始回合** |
| salience 通道 | ✅ 以 `/remember` 实现 | 比论文打分方案更简单可靠 |
| 每轮注入 | ⚠️ 可选，默认关 | 见决策 4 |

**结论：这是"受 RecMem 启发"的工程实现，不是论文复现。** README 目前写的是 "based on the ideas in"，措辞准确；建议在仓库描述里也避免使用 "official" 或 "implementation of RecMem"。

---

## 3. 不变量（reviewer 逐条验证清单）

| # | 不变量 | 在哪里保证 | 怎么验证 |
|---|---|---|---|
| 1 | **原始回合永不因巩固而丢失** | `engine.js:82` 先 `putTurn`，巩固是独立异步任务；失败只 `bump('consolidationFailures')` | `engine.test.js` 三个失败用例 |
| 2 | **不 append 新事件类型** | 全文无 `session.append` | `grep -r "append(" src/` 应为空 |
| 3 | **开关不落配置/不落存储** | `mode.js` 只读 `command/run`；`store` 无 mode 字段 | `grep -n "mode" src/store.js` 应为空 |
| 4 | **只索引真人输入** | `turns.js:38` + `plugin.js:231` 两处调用 | `turns.test.js` 枚举 14 种 kind |
| 5 | **幂等** | 回合键 `sessionId#turn` + `storeKey()`；节点 id = hash(workspace,kind,text) | `engine.test.js` 幂等用例 |
| 6 | **合并只标记不删除** | `store.supersede`（当前未被调用，为 merge-first 预留） | 读代码 + 未来用例 |
| 7 | **per-agent 资源双清理** | `plugin.js:415` 在 `agent.ctx` 注册并存 disposer，`agent/disposed` 与插件卸载都释放 | `wiring.test.js` |
| 8 | **摘要不进聊天历史** | 走 `systemPrompt.section`，不是 `inject`/`pre-step` | 读代码；线上可查日志无新增 user/message |
| 9 | **注入内容可识别** | `MEMORY_MARKER` 前缀，摄取时跳过 | `turns.test.js` |
| 10 | **配置只走 Config** | `config.js`；无任何 profile 文件写入 | `grep -r "cordis.patch" src/` 应为空 |

---

## 4. 存储模型

```
domain: memory_recmem  v1  layout=per-record  invalidRecords=backup-and-skip
  global : { schemaVersion, embedderId, embedderModel, dim, createdAt, counters, lastPruneAt }
  turns.[key] : { key, workspace, sessionId, turn, ts, text, tokens, vec, dim, embedModel, consolidated }
  nodes.[id]  : { id, workspace, kind, ts, importance, text, vec, dim, embedModel, refs[], supersededBy, source }
```

- **键映射**：逻辑键 `sessionId#turn` 含 `#`，per-record 只接受 `[a-zA-Z0-9_-]`，所以 `storeKey() = 清洗(96) + "_" + sha1[0:6]`。这是真实踩过的坑（见 `wiring.test.js` 的 key 字符集用例）。
- **向量编码**：`Float32Array` → base64，512 维 = 2.7 KB/条（JSON 数组要 30 KB）。
- **容量**：每 workspace 6000 回合 / 4000 节点，每 200 次摄取淘汰一次；pinned 永不淘汰。
- **计数器**：攒 20 次写一次 `global.json`（避免每回合一次全量写）；`/memory stats` 读内存值，所以准。

---

## 5. 失败模式矩阵

| 环节挂了 | 用户看到什么 | 数据后果 |
|---|---|---|
| 模型加载失败 | 插件降级为 lexical，日志一条 warn | 记忆仍工作，语义变弱 |
| embedding 请求失败 | 该回合跳过，日志 warn | 原始回合**不入库**（这是唯一会丢数据的路径，但只丢"没索引"，日志仍在） |
| 门控/巩固 LLM 失败 | 静默 | **不丢**：原回合保留、不写半成品、计失败数、冷却后重试 |
| 模型返回 `[]` | 同本次不巩固 | 同上（P0-1 回归测试覆盖） |
| 模型返回畸形 JSON | 同本次不巩固 | 同上（P0-4 回归测试覆盖） |
| 存储写失败 | 日志 warn | 该回合丢失入库；domain 自身保证单条原子 |
| 插件被卸载 | 命令/工具消失 | 已写入记忆保留；重装后继续可读 |
| 进程崩溃 | — | 已 ack 的写入是 durable 的（domain 先落盘再返回） |

---

## 6. DSH 接口使用（reviewer 对照 practices 检查）

| 接口 | 用法 | 是否符合官方实践 |
|---|---|---|
| `ctx.storageDomain.open(defineDomain(...))` | domain 句柄在 `boot()` 打开，卸载时 `close()` | ✅ |
| `ctx.sessionProjections.register` | host-only 单元，`stateOf(session)` 同步读 | ✅ |
| `ctx.commands.register` | `/memory`、`/remember` | ✅（依赖框架记录的 `command/run`） |
| `ctx.tools.register` | `memory_recall`，带 `output.render` | ✅ |
| `ctx.systemPrompt.section` | 注册在 `agent.ctx`，同步 provider | ✅ |
| `session/event` | 只用于逐事件维护缓冲，不重扫 `session.events` | ✅ |
| `agent/created` / `agent/disposed` | 双清理 | ✅ |
| `agent/pre-step` | 仅在 `injection.mode=auto` 时注册 | ✅（rewrite 时 spread decision） |
| `ctx.llm.stream` | 只在巩固时调用 | ✅ |
| 新事件类型 | 未使用 | ✅ |
| `system-prompt/assemble` 塞文本 | 未使用 | ✅ |

---

## 7. 已知不足（建议在 README 的 "Limitations" 里公开）

1. **raw 层默认不参与召回**。论文的三路检索里 raw 是"不可替代"的一层，这里默认只用于门控；已做成**项目级开关** `/memory raw on|off`（`engine.js:recall` 按设置拼接候选）。
2. **merge-first 已实现（版本链）**。新 episode 与旧的高度相似时，先让模型合并，写新版本（`version+1`、继承 `chainId`），**再**给旧版本打 `supersededBy`；写入顺序保证新写失败时旧版本仍活着。旧版本由 `gcVersions` 按 `versionRetentionDays` 清理，且只删"已有存活后继"的记录，最新版本永不删除。
3. **巩固没有超时/重试**。`llm.complete` 只调用一次，转瞬失败就等下个冷却周期；也没有 AbortSignal 超时。
4. **换 embedding 模型后旧向量静默失效**。`cosine` 长度不等返回 0，不会报错，也不会迁移。配置里已有 `embedderId/dim` 字段，但没写迁移逻辑。
5. **没有 `/forget`**。删除只能手动清目录。
6. **`plugin.js` 500+ 行偏大**。命令、工具、agent 生命周期可以拆三个文件，但当前内聚性尚可。
7. **已存在的会话不会拿到摘要 section**。section 在 `agent/created` 注册，老会话需要重启才生效。
8. **计数器落盘滞后**（有意取舍）。
9. **没有并发上限**：多个 workspace 同时触发巩固会并发调用 LLM，只有 per-workspace 冷却。
10. **配置目前没有图形界面**，只能用 `/memory` 命令。UI 弹窗的落点已确认（`conversation.session.header.actions`），但静态 bundle 的 client→host 桥需要 typert Remote 清单，未在本轮实现。

---

## 8. 发布前 checklist

### 必须做

- [ ] **补 `LICENSE`**（当前 package.json 声明 MIT，但没有 LICENSE 文件）
- [ ] **补 `THIRD_PARTY_NOTICES.md`**：bge-small-zh-v1.5（MIT）、ONNX Runtime Web（MIT）、Xenova ONNX 转换
- [ ] **补 `.gitignore`**（`node_modules/`、`*.log`）
- [ ] **决定 37.7 MB 二进制怎么托管**：GitHub 单文件警告阈值 25 MB，模型 23.9 MB 刚好在边缘；建议 Git LFS 或改为 release 附件 + 首次运行下载
- [ ] **命名归属**：`dsh-recmem` 容易被误读为 RecMem 官方实现，README 加一句 "unofficial, inspired by"
- [ ] **`private: true`**：只影响 `npm publish`；若打算发 npm，改成 false 并加 `publishConfig`

### 建议做

- [ ] 加 `npm test` script（已验证可用）
- [ ] 加 `repository` / `keywords` / `engines` 字段
- [ ] 加一个 GitHub Actions：`node --test "tests/*.test.js"`（Windows + Ubuntu 各跑一次）
- [ ] 在 README 放一张 `~/.dsh/storages/memory_recmem` 的结构截图或示例
- [ ] 把 §7 的不足写进 README 的 Limitations
- [ ] 发布前 `grep -ri "secret\|token\|apikey" .` 确认无凭据（当前无）

---

## 9. 建议的审查顺序（2 小时）

| 时间 | 看什么 | 目的 |
|---|---|---|
| 0:00–0:10 | `index.js` + `src/plugin.js:107-190`（boot） | 确认接线与资源清理 |
| 0:10–0:30 | `src/memory/engine.js:82-213`（ingest + consolidate） | **核心**：顺序、失败路径、是否丢数据 |
| 0:30–0:50 | `src/memory/turns.js` 全文 | 最容易出隐蔽 bug 的地方（来源过滤、时间归属） |
| 0:50–1:05 | `src/store.js` | 键映射、缓存失效、淘汰 |
| 1:05–1:25 | `src/memory/prompts.js` + `render.js` | 注入面（prompt injection）与预算 |
| 1:25–1:40 | 跑测试，读 `engine.test.js` + `wiring.test.js` | 判断测试是否真的覆盖了声明 |
| 1:40–2:00 | 装进 `dsh-dev` profile 实跑一轮 | 看 `/memory`、`/remember`、`memory_recall` 是否真能用 |

### 5 分钟快速验证

```powershell
cd dsh-recmem
npm install
node --test "tests/*.test.js"          # 期望 75 pass
dsh dsh-dev                            # 用开发 profile 起一个实例
# 在新会话里：
/memory                                # 期望看到状态与模型信息
/remember 这个仓库禁止直接 push main
/memory stats
```

---

## 10. 我认为最值得你亲自看的三处

1. **`engine.js:82-133` 的写入顺序**——这是"会不会丢记忆"的唯一防线。先落 raw，再门控，再异步巩固；任何一步失败都不回退已落盘的 raw。
2. **`turns.js:38-59` 的来源过滤**——它决定了记忆里会不会混进 harness 的注入文本。我们在这里踩过坑（实时路径漏过滤），所以现在两处都调同一个函数。
3. **`plugin.js:415-489` 的 per-agent 注册**——最容易泄漏的地方：`agent.ctx` 的注册不会随插件卸载自动清理，必须自己存 disposer 并在 `agent/disposed` 与插件卸载两处释放。
