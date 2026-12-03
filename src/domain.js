/**
 * 持久化结构（DSH storageDomain）。
 *
 * 三张表：
 *   turns    原始回合索引 —— 派生自会话日志，删掉可重建；但它是"原文"，永不因巩固而删
 *   nodes    记忆节点    —— episodic（叙事）/ semantic（事实）/ pinned（用户钉住）
 *   settings 项目级设置   —— raw 召回开关、本项目是否启用
 *
 * 关键设计：
 * - `layout: 'per-record'`：单条写入不重写整份文件（记忆会持续增长）
 * - `invalidRecords: 'backup-and-skip'`：坏记录备份后跳过，不阻塞整个插件启动
 * - 节点带 `chainId` + `version` + `supersededBy`：合并走版本链，见 engine.consolidate
 * - 所有新字段都有 `.default()`，旧记录能通过新 schema（已实测）
 *
 * 注意：defineDomain 由调用方注入，这样本模块可以在不加载 DSH 的情况下单测。
 */
import { z } from 'zod'

const turnSchema = z.object({
  key: z.string(),
  workspace: z.string(),
  sessionId: z.string(),
  turn: z.number(),
  ts: z.number(),
  text: z.string(),
  tokens: z.number(),
  vec: z.string(),
  dim: z.number(),
  embedModel: z.string(),
  consolidated: z.boolean(),
})

const nodeSchema = z.object({
  id: z.string(),
  workspace: z.string(),
  kind: z.enum(['episodic', 'semantic', 'pinned']),
  text: z.string(),
  ts: z.number(),
  importance: z.number(),
  vec: z.string(),
  dim: z.number(),
  embedModel: z.string(),
  refs: z.array(z.object({ sessionId: z.string(), turn: z.number() })),
  supersededBy: z.string(),
  chainId: z.string().default(''),
  version: z.number().default(1),
  source: z.string(),
})

const settingsSchema = z.object({
  workspace: z.string(),
  rawRecall: z.boolean().default(false),
  enabled: z.boolean().default(true),
  updatedAt: z.number(),
})

const globalSchema = z.object({
  schemaVersion: z.number(),
  embedderId: z.string(),
  embedderModel: z.string(),
  dim: z.number(),
  createdAt: z.number(),
  counters: z.object({
    turnsIndexed: z.number(),
    gateAttempts: z.number(),
    gateHits: z.number(),
    consolidations: z.number(),
    consolidationFailures: z.number(),
    factsExtracted: z.number(),
    episodesCreated: z.number(),
    llmTokens: z.number(),
    recallCalls: z.number(),
    mergeAttempts: z.number().default(0),
    mergeAccepted: z.number().default(0),
    mergeFailures: z.number().default(0),
  }),
  lastPruneAt: z.number(),
})

/**
 * DSH 的 domain 存储：schema 校验 + 先落盘后返回 + 同步读。
 * per-record 布局让单条写入不重写整份文件；坏记录备份后跳过，不拖垮整体。
 *
 * `defineDomain` 由调用方注入（index.js 从 DSH 安装目录解析），
 * 这样领域定义可以在不加载 DSH 的情况下被单测覆盖。
 */
export function createMemoryDomain(defineDomain) {
  return defineDomain({
    name: 'memory_recmem',
    version: 1,
    layout: 'per-record',
    invalidRecords: 'backup-and-skip',
    global: {
      schema: globalSchema,
      initial: {
        schemaVersion: 1,
        embedderId: '',
        embedderModel: '',
        dim: 0,
        createdAt: 0,
        counters: {
          turnsIndexed: 0,
          gateAttempts: 0,
          gateHits: 0,
          consolidations: 0,
          consolidationFailures: 0,
          factsExtracted: 0,
          episodesCreated: 0,
          llmTokens: 0,
          recallCalls: 0,
          mergeAttempts: 0,
          mergeAccepted: 0,
          mergeFailures: 0,
        },
        lastPruneAt: 0,
      },
    },
    tables: {
      turns: { valueSchema: turnSchema },
      nodes: { valueSchema: nodeSchema },
      settings: { valueSchema: settingsSchema },
    },
  })
}
