# 发布与上架

本文说明三种分发方式，以及 dsh-market 索引条目的字段要求。

---

## 0. 三种安装渠道对照

| 渠道 | 怎么装 | 需要什么 |
|---|---|---|
| **本地目录**（开发） | `plugin_manager install_bundle` / 插件页「添加插件」→ 选目录 | 无 |
| **DSH 命令行** | `dsh plugin --profile web add <spec>` | `<spec>` 是 pnpm 能解析的东西：npm 包名、git URL、本地路径 |
| **dsh-market 图形化** | 市场里点安装 | 包必须能从 npm 或 git 装到；且市场索引里有条目 |

命令行与市场的安装动作最终都落到 pnpm，所以**包本身合格**（`dsh.bundle.patch` + 可解析的 spec）就能装；
市场只是多一层"索引 + 元数据"。

---

## 1. 让包可被 pnpm 装到

两种签名方式，选一种即可：

### A. 发布到 npm（推荐）

```powershell
npm publish
```

之后：

```powershell
dsh plugin --profile web add dsh-recmem
```

发布前确认：

- `private` 必须是 `false`（本仓库已设为 false）
- `publishConfig.access: "public"`
- `files` 列全（本仓库已包含 `index.js`、`client.js`、`src`、`docs`、`locale`、`icon.svg`）
- **仓库里没有二进制**：模型按需下载，推理引擎来自 `onnxruntime-web` 依赖

### B. 直接用 git

```powershell
dsh plugin --profile web add github:<user>/<repo>
```

市场同样支持 `source.type = "git"`，但要求仓库根就是 bundle 包（或市场条目里的 `repository.directory` 指对子目录）。

---

## 2. dsh-market 索引条目

市场索引是 `https://cdn.jsdelivr.net/gh/realguan/dsh-plugin-market@dist/dsh-index.json`，`format: 1`。
每条插件的字段（摘自真实条目）：

```jsonc
{
  "name": "dsh-recmem",                 // 包名，必须与 npm/git 装出来的一致
  "title": "RecMem 记忆",
  "description": { "en": "...", "zh": "..." }, // 两种语言都要
  "icon": "https://cdn.jsdelivr.net/npm/dsh-recmem@0.1.0/icon.svg", // 可选
  "author": "<你的 GitHub 名>",
  "homepage": "https://github.com/<user>/dsh-recmem",
  "repository": { "url": "https://github.com/<user>/dsh-recmem" },
  "metadata": {
    "category": "memory",                      // 必须是索引 metadata.categories 里的 key
    "keywords": ["dsh", "dsh-plugin", "memory", "long-term-memory"],
    "labels": ["network", "fs-write", "fs-read", "llm"],  // 见 §3
    "sortKeys": { "downloads": 0, "stars": 0, "added": 1796... }
  },
  "versions": [
    {
      "version": "0.1.0",
      "publishTimestamp": 1796...,
      "source": { "type": "npm" },             // 或 { "type": "git", "url": "...", "commit": "..." }
      "engines": { "dsh": ">=0.2.2-rc.1 <0.3.0-0" }
    }
  ]
}
```

仓库里放了模板：`market-entry.json`，把 `<占位符>` 换成真实值即可提交给市场索引仓库。

### 分类

`memory` 是索引里已有的分类（"Memory / 记忆"），我们的插件归这里。

### 排序键

`sortKeys` 里的 `downloads`/`stars`/`added` 由索引维护方统计，提交时按实际填或留 0。

---

## 3. 行为标签（labels）

市场用标签提示插件会做什么，必须如实填写：

| 标签 | 含义 | 本插件 |
|---|---|---|
| `network` | 发起网络请求 | ✅ 下载模型（默认 hf-mirror） |
| `fs-write` | 写文件 | ✅ 写 `~/.dsh/memory-recmem/` 与插件存储 |
| `fs-read` | 读文件 | ✅ 读模型文件、读会话事件 |
| `llm` | 调用模型 | ✅ 巩固时调用当前会话模型 |
| `env` | 读环境变量 | ❌ |
| `shell` | 执行 shell 命令 | ❌ |
| `subagent` | 派发子智能体 | ❌ |
| `credentials` | 读取凭据 | ❌ |

---

## 4. 安全：HTTP 路由必须做访问检查

市场对"HTTP 路由没有 DSH 访问检查"的插件会在描述里**明确标注警告**（索引里已有多条这样的条目）。
本插件的设置页需要一个 `/api/memory-recmem` 路由，已做同源校验（`isSameOriginRequest`）：
`sec-fetch-site: cross-site` 或 `Origin` 与 `Host` 不一致时直接 403。

新增路由时请沿用这个校验，否则上架描述会带安全警告。

---

## 5. 版本兼容

`package.json` 里声明了 `engines.dsh = ">=0.2.2-rc.1 <0.3.0-0"`，市场条目里也写同一句。
plugin_manager 在安装时会检查 `engines.dsh`（否则回落到 DSH peer 依赖），不满足会阻止安装。

发布新版本时记得同步：

1. `package.json` 的 `version`
2. `engines.dsh`（如果用了新 API）
3. 市场索引里的 `versions` 数组（追加，不要覆盖旧版本）

---

## 6. 发布检查清单

- [ ] `private: false`
- [ ] `publishConfig.access: public`
- [ ] `files` 覆盖所有运行时文件（含 `src`、`client.js`、`docs`、`locale`、`icon.svg`）
- [ ] `npm pack --dry-run` 确认没有二进制、没有 `node_modules`、没有测试数据
- [ ] 仓库根有 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`
- [ ] `npm test` 全绿
- [ ] 市场条目 `description` 中英双语、`repository.url` 可访问
- [ ] `labels` 如实填写
- [ ] 若发布到 npm：`npm publish --dry-run` 看一遍再发
