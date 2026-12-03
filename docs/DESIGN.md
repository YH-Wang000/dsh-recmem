# 设计说明

> 面向维护者与 reviewer。论文背景与取舍见 [PAPER.md](PAPER.md)，审查清单见 [REVIEW.md](REVIEW.md)。

---

## 1. 目标与边界

**目标**：给 DSH 加上跨会话的长时记忆，按项目共享、按会话开关、离线可用、失败不丢数据。

**不做**：

- 不做多模态（只处理文本回合）
- 不自建向量数据库（DSH 没有，进程内暴力检索在本规模下更快）
- 不重写论文的 prompt 体系（那是最难复制的资产）
- 默认不做逐轮注入（DSH 里注入会永久进入会话历史）

---

## 2. 分层

```
index.js                 入口：解析 DSH 的 defineDomain → 注入 wire()
src/plugin.js            DSH 适配层：boot、命令、工具、事件、agent 生命周期、清理
src/wiring/*             （当前留在 plugin.js 内，职责见文件头注释）
src/memory/engine.js     核心编排：摄取 → 门控 → 巩固 → 召回
src/store.js             domain 封装：键映射、缓存、设置、版本清理
src/domain.js            zod schema + domain 定义
src/embed/*              embedding provider（内置 ONNX / 词面兜底）
src/memory/turns.js      来源过滤 + 回合重建
src/memory/prompts.js    prompt 与 JSON 强校验
src/memory/mode.js       会话开关折叠（纯函数）
src/memory/gate.js       相似度筛选（纯函数）
src/memory/render.js     摘要/注入/召回渲染
client.js                Client 半：标题旁的配置面板
```

**关键约束：DSH 耦合只在 520 行内（`index.js` + `src/plugin.js`），其余 1380 行不 import 任何 DSH 包**。因此核心逻辑可以被 `node --test` 完整覆盖，也能移植到别的宿主。

## 3. 数据流

```
session/event
  turn/start          开缓冲
  user/message        isUserAuthored? → stripHarnessMetadata → 缓冲
  assistant/message   缓冲
  turn/end            engine.ingestTurn
                        ├─ 幂等检查（sessionId#turn）
                        ├─ embedding（ingestMaxTokens=256）
                        ├─ store.putTurn → **raw 先落盘**
                        ├─ 门控：同 workspace 未巩固回合的余弦
                        └─ 达标 → 异步 consolidate
                                ├─ LLM episodes → 校验
                                ├─ 每条：相似旧版本？→ LLM 合并 → 先写新版本 → 标记旧版本
                                ├─ LLM facts（以 episode 为参照）→ 校验 → 写 semantic
                                └─ 标记 cluster 已巩固（raw 保留）

agent/created
  ├─ agent.ctx.systemPrompt.section → digestSync()（同步，不落历史）
  └─ 可选 agent/pre-step 注入（默认关）
```

## 4. 数据模型

domain `memory_recmem` v1，`per-record`，`invalidRecords: backup-and-skip`。

| 表 | 键 | 字段 | 说明 |
|---|---|---|---|
| `turns` | 安全键(`sessionId#turn`) | workspace、sessionId、turn、ts、text、tokens、vec、dim、embedModel、consolidated | 原始回合索引；派生自会话日志，可重建 |
| `nodes` | 节点 id（hash） | workspace、kind、text、ts、importance、vec、dim、embedModel、refs、supersededBy、**chainId**、**version**、source | 记忆节点 |
| `settings` | 安全键(workspace) | workspace、rawRecall、enabled、updatedAt | 项目级设置 |

**键映射**：per-record 只接受 `[a-zA-Z0-9_-]+`，逻辑键含 `#`，所以 `storeKey = 清洗(96) + "_" + sha1[0:6]`。这是实测踩过的坑。

**向量**：`Float32Array → base64`（512 维 ≈ 2.7 KB，JSON 数组要 30 KB）。

**版本链**（merge-first 的载体）：

```
v1(id=A, chainId=A, version=1)
  └─ 合并 → v2(id=B, chainId=A, version=2)，A.supersededBy = B
                └─ 合并 → v3(id=C, chainId=A, version=3)，B.supersededBy = C
检索只看 supersededBy 为空的节点 → 自动"用最新"
清理只删「有存活后继 + 超过 versionRetentionDays」的旧版本 → 最新永不删
```

## 5. 失败语义

| 环节 | 行为 | 数据后果 |
|---|---|---|
| embedding 失败 | 该回合跳过 | 不入库（原文仍在会话日志） |
| LLM 空数组 / 畸形 JSON | 不写半成品，计失败 | **不丢**，冷却后重试 |
| LLM 抛错 | 同上 | 同上 |
| 合并失败 | 回落到新建 | 旧版本存活，新内容另存 |
| 新版本写入失败 | 不标记旧版本 | 旧版本继续可检索 |
| 存储写失败 | 计失败 | domain 保证单条原子 |
| 进程崩溃 | — | 已 ack 的写入 durable |

**一条铁律**：任何路径都不允许"先删旧、再写新"。合并只做"写新 + 标记旧"。

## 6. 上下文入口（为什么默认不做逐轮注入）

| 入口 | 是否进会话历史 | 每轮成本 | 用途 |
|---|---|---|---|
| `systemPrompt.section` | ❌ | 低（可被 prompt cache 命中） | 常驻摘要（≤400 token） |
| `agent/pre-step` 改写消息 | ✅ 永久 | 高 | 按需注入（默认关） |
| `memory_recall` 工具 | 仅调用时 | ≈0 | 模型主动查细节 |

DSH 里通过消息注入的内容会作为持久用户消息留在日志中。50 轮 × 1.5k token ≈ 7.5 万 token，且会被 compaction 当正文处理——这与记忆系统"省上下文"的目标相反。

## 7. 与 DSH 扩展点的映射

| 需求 | 用到的接口 | 注意 |
|---|---|---|
| 会话开关 | `ctx.sessionProjections.register` 折叠 `command/run` | 纯函数、可重放、fork 继承 |
| 捕获回合 | `ctx.on('session/event')` | 只维护缓冲，不重扫 `session.events` |
| 常驻摘要 | `agent.ctx.systemPrompt.section` | provider 必须同步 |
| 按需检索 | `ctx.tools.register` + `output.render` | 返回 JSON 值 |
| 巩固模型 | `ctx.llm.stream` | 跟随会话模型，零密钥 |
| 项目设置 | `ctx.storageDomain` 的 `settings` 表 | 不是会话事件，所以不能放日志 |
| 清理 | `ctx.effect` + `agent/disposed` | `agent.ctx` 注册不会随插件卸载自动清 |

## 8. 客户端配置面板

**位置**：`conversation.session.header.actions`（官方描述 "Title-adjacent Session actions"）。

**通信**（实测确认，不是猜测）：

- 静态 bundle 的 client 半**拿不到**动态包的 `host.call`；
- 通道是 `ctx.remote.commands.execute(agentId, line, attachments, signal)`；
- Cordis 的注入守卫对 `ctx.remote` 与 `ctx.remote.commands` **分别校验**，两个都要声明；
- 返回值是 `RemoteResult` 信封：`{ ok, value: { commandId, result } }`，业务文本在 `value.result.text`。

**读取**：`/memory config` 返回一行 JSON（workspace、mode、effective、rawRecall、enabled、turns、nodes）。
**写入**：`/memory raw on|off`、`/memory project on|off`，Host 写 `settings` 表，立即生效。

**代价**：每次读写都会在对话里留一条命令记录（DSH 的审计机制，无法绕过）。

## 8.5 模型按需下载与降级

模型不再随包，**仓库里没有任何二进制**：模型按需下载，推理引擎来自 npm 依赖
`onnxruntime-web`（首次运行时把它需要的三个文件复制到 `~/.dsh/memory-recmem/runtime/`）。
`src/model-manager.js` 负责：

- 固定文件清单，缺哪个下哪个；已存在跳过
- 先写 `.part` 再 rename；`content-length` 不符则丢弃，避免"半个模型被当成可用"
- 进度按字节上报，设置页轮询
- 源可配置（默认 `hf-mirror.com`）

**降级是默认行为，不是异常**：

```
模型缺失/加载失败 → createEmbedder 返回 lexical（fallbackReason 记录原因）
                   → 插件照常工作，只降语义质量
                   → 按钮变灰、面板显示原因；下载完成后 setEmbedder() 热切换，无需重启
```

`fallbackReason` 的取值：`model-not-downloaded` / `configured` / 具体错误信息。
客户端据此渲染提示文案（原因 + 影响 + 修复路径 + 上次下载错误）。

## 9. 容量与成本

| 项 | 默认 | 说明 |
|---|---|---|
| 每 workspace 回合上限 | 6000 | 按时间淘汰 |
| 每 workspace 节点上限 | 4000 | 按 importance × 时间淘汰，pinned 永不淘汰 |
| 版本保留 | 30 天 | 只删有存活后继的旧版本 |
| 单条 embedding | 25 ms（短）/ 130 ms（128 token） | 每回合一次 |
| LLM 调用 | 0 次（未触发时） | 只在门控命中时 |
| 常驻内存 | ≈160 MB | 模型 + wasm |

## 10. 已知限制

完整清单见 [REVIEW.md](REVIEW.md) §7。最重要的三条：

1. **raw 默认不召回**（可开）；检索不是三路独立预算。
2. **换 embedding 模型后旧向量静默失效**（cosine 长度不等返回 0），没有迁移逻辑。
3. **巩固没有超时/重试**，失败等下一个冷却周期。

## 11. 代码地图（按修改频率排序）

| 想改什么 | 看哪里 |
|---|---|
| 门控参数、巩固流程 | `src/memory/engine.js` |
| prompt 或输出校验 | `src/memory/prompts.js` |
| 什么算真人输入 | `src/memory/turns.js` |
| 存储字段/迁移 | `src/domain.js`、`src/store.js` |
| 新命令/工具 | `src/plugin.js` |
| 面板 UI / 通信 | `client.js` |
| 默认参数 | `src/config.js` |
