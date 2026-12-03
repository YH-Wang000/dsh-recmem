# dsh-recmem

> 仓库：[YH-Wang000/dsh-recmem](https://github.com/YH-Wang000/dsh-recmem)

给 [DeepSeek Harness](https://github.com/) 的**会话级长时记忆**插件：按项目共享、按会话开关、模型按需下载、仓库零二进制。

> Session-scoped long-term memory for DSH, inspired by the RecMem paper
> (*RecMem: Recurrence-based Memory Consolidation for Efficient and Effective
> Long-Running LLM Agents*, arXiv [2605.16045](https://arxiv.org/abs/2605.16045), ACL 2026 Findings),
> rebuilt on DSH's native extension points.

---

## 它解决什么

新会话开始时，agent 不知道这个项目的历史：约定、踩过的坑、已经做过的决定。
这个插件把过去的对话整理成三层记忆，在需要时提供，而且**只在话题反复出现时才花模型调用**。

- **原始回合索引**：每轮对话的向量索引，永不因巩固而删除
- **情景记忆**：一条线索如何在多轮里演进
- **语义事实**：被叙事压缩掉的细节，以及你用 `/remember` 钉住的约束
- **版本链**：同类记忆合并时生成新版本，旧版本保留可回滚，最新版本永不删除

## 安装

要求 DSH ≥ 0.2.2。插件是 Host-only bundle（另带一个可选的配置面板客户端）。

**方式一：插件管理页**
「插件」→「添加插件」→ 选择本目录（本地目录会以 link 方式安装，改代码即生效）。

**方式二：命令行**
```powershell
# 发布到 npm 后
dsh plugin --profile <profile> add dsh-recmem

# 或者直接用 git（无需发布）
dsh plugin --profile <profile> add github:YH-Wang000/dsh-recmem
```

无需 API key。**仓库里没有任何二进制**：推理引擎是 npm 依赖 `onnxruntime-web`，
模型首次使用时在「设置 → 记忆」里点一下下载（约 24 MB）。模型没下好时插件自动退化为
字面匹配，不会影响 DSH 运行。

## 使用

| 命令 | 作用 |
|---|---|
| `/memory` | 查看本会话状态、项目设置与记忆规模 |
| `/memory on` / `off` / `auto` | 本会话开关（存进会话日志，重开与 fork 都正确） |
| `/memory raw on` / `off` | **项目级**：原始回合是否参与召回（默认关） |
| `/memory project on` / `off` | **项目级**：本项目是否启用记忆 |
| `/memory stats` | 巩固/合并/召回计数与 token |
| `/remember <内容>` | 钉住一条长期事实（绕过"复发"门控） |

还有 **`memory_recall`** 工具，模型需要细节时会自己检索。

**配置面板**：会话标题右侧的「记忆」按钮，两个开关（启用记忆 / 原始回合召回），点外面或 Esc 关闭，即时生效。

**模型下载**：「设置 → 记忆」页。显示已安装/未安装、下载进度、失败原因，可重试。
未安装或加载失败时，标题按钮变灰并显示「记忆（字面）」，点开能看到具体原因和修复路径。

## 配置

在 profile 的 `cordis.patch.yml` 覆盖（条目 id `memory-recmem`）：

```yaml
- id: memory-recmem
  config:
    defaultEnabled: true
    embedding:
      provider: local-onnx      # local-onnx（内置）| lexical（纯词面兜底）
      queryMaxTokens: 128
    consolidation:
      simThreshold: 0.62        # 必须按模型标定，见 docs/PAPER.md
      countThreshold: 5
      mergeThreshold: 0.75
      versionRetentionDays: 30
    injection:
      mode: digest              # digest | auto（逐轮注入，会进历史）| off
```

完整字段见 `src/config.js` 与 [`docs/DETAIL.md`](docs/DETAIL.md)。

## 设计

| 文档 | 内容 |
|---|---|
| [`docs/PAPER.md`](docs/PAPER.md) | 论文讲了什么、关键证据、我们取/舍了什么 |
| [`docs/DESIGN.md`](docs/DESIGN.md) | 架构、数据模型、失败语义、版本链、DSH 扩展点映射 |
| [`docs/REVIEW.md`](docs/REVIEW.md) | 代码审查清单、不变量、已知限制、发布前 checklist |
| [`docs/DETAIL.md`](docs/DETAIL.md) | 面向使用者的说明（插件详情页内容） |

几条关键决定：

- **开关状态来自会话日志**（`command/run`），不落配置、不落存储——所以重放、fork、重装都不漂。
- **只索引 `source.kind === 'user'` 的消息**。DSH 每回合会追加多条注入消息（运行时上下文、技能目录、时间戳、后台任务通知），按结构过滤比匹配文本稳定。
- **默认不做逐轮注入**。DSH 里注入的消息会永久进入会话历史；论文自己也承认短对话上全量上下文更强。默认只做常驻摘要 + 工具检索。
- **合并先写新、再标记旧**。新版本写入失败时旧版本仍然存活。

## 已知限制

- 短对话上不如"直接把全部历史给模型"（论文实测 84.18 vs 81.10），所以默认不注入。
- 换 embedding 模型后，已有向量会静默失效，需要重建（`dim`/`embedderId` 已记录，但迁移逻辑未实现）。
- 巩固没有超时与重试，失败要等下一个冷却周期。
- 每次通过面板改设置，会在对话里留下一条命令记录（DSH 审计机制）。

## 开发

```powershell
npm install
npm test        # node --test "tests/*.test.js"，80 个用例
```

测试覆盖：分词器小写化修复、真实模型推理、门控边界、畸形模型输出、失败保全、幂等、
工作区隔离、来源过滤、命令/工具接线、合并版本链与 GC、项目级开关。

## 目录结构

```
index.js             Host 入口（注入 defineDomain）
client.js            配置面板 + 设置页（Client 半）
src/
  plugin.js          DSH 接线层
  model-manager.js   模型下载、状态、原子落盘
  config.js          schemastery 配置
  domain.js          zod schema + domain
  store.js           domain 封装、缓存、版本清理
  memory/            engine / turns / prompts / gate / mode / render
  embed/             provider / 本地 ONNX / 词面兜底 / 分词器
docs/               设计、论文笔记、审查指南、使用说明
tests/              12 个测试文件 / 85 个用例
```

## 论文

本插件的算法思路来自 **RecMem**：

> *RecMem: Recurrence-based Memory Consolidation for Efficient and Effective Long-Running LLM Agents*
> arXiv [2605.16045](https://arxiv.org/abs/2605.16045)，ACL 2026 Findings

核心主张是"只有反复出现的内容才值得花大模型的钱去记"：原始回合只建 embedding 索引，
复发达标才合成叙事，再用语义精炼把被压缩的细节捞回来。

本实现是**受其启发**的工程版本，不是官方实现，也不是论文复现——差异与原因（含参数重标定、
默认不做逐轮注入、版本链合并等）见 [docs/PAPER.md](docs/PAPER.md)。

## 许可证

MIT。内置模型与运行时：BAAI/bge-small-zh-v1.5（MIT）、ONNX Runtime Web（MIT），
详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

本项目受 RecMem 论文启发，**不是**其官方实现。
