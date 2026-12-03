/**
 * 插件配置（schemastery，DSH 用它校验 cordis.patch.yml 里的 config）。
 *
 * 原则：凡是"用户可能想调"的数值都放这里，代码里不写死；
 * 凡是"改了会让已有数据失效"的（embedding 模型）都写清后果。
 * 默认值来自实测（见 docs/PAPER.md 与 docs/DESIGN.md），不是论文默认值。
 */
import Schema from '@deepseek-ai/schemastery'

/**
 * 插件配置。全部字段都能在 profile 的 cordis.patch.yml 里覆盖。
 * 这里只用基础类型（boolean/number/string/object），避免 schemastery 版本差异。
 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(true).description('总开关。关闭时插件不注册任何钩子。'),
  defaultEnabled: Schema.boolean().default(true).description('新会话默认是否开启记忆；单个会话可用 /memory on|off 覆盖。'),
  includeSubagents: Schema.boolean().default(false).description('是否索引子代理会话（默认排除，避免过程噪音污染记忆）。'),

  ingest: Schema.object({
    sourceKinds: Schema.array(Schema.string())
      .default(['user'])
      .description('哪些来源的用户消息算真人输入。默认只收 kind=user；DSH 的注入消息（runtime-context、skill-catalog、time-context、tool-jobs 等）会被自动排除。'),
  }).description('摄取过滤。'),

  model: Schema.object({
    dir: Schema.string().default('').description('模型存放目录，留空用 ~/.dsh/memory-recmem/models。'),
    baseUrl: Schema.string()
      .default('https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/')
      .description('模型下载源前缀；国内可用 hf-mirror，海外可改 https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/main/'),
  }).description('模型下载。'),

  embedding: Schema.object({
    provider: Schema.string().default('local-onnx').description('local-onnx（内置离线模型）或 lexical（纯词面兜底）。'),
    queryMaxTokens: Schema.number().default(128).description('检索/门控时输入截断的 token 数。实测 128 约 130ms。'),
    ingestMaxTokens: Schema.number().default(256).description('后台摄取时输入截断的 token 数。'),
    lexicalDim: Schema.number().default(256).description('lexical 兜底向量的维度。'),
  }).description('相似度计算方式。'),

  consolidation: Schema.object({
    simThreshold: Schema.number().default(0.62).description('相似度门槛（本地 bge 模型实测区间 0.60-0.65）。'),
    countThreshold: Schema.number().default(5).description('累计多少个相似回合才触发巩固。'),
    maxClusterTurns: Schema.number().default(12).description('一次巩固最多取多少个相关回合。'),
    cooldownMs: Schema.number().default(180000).description('同一工作区两次巩固之间的最小间隔。'),
    maxEpisodes: Schema.number().default(3).description('单次巩固最多生成几个 episode。'),
    maxFacts: Schema.number().default(8).description('单次精炼最多产出几条事实。'),
    mergeThreshold: Schema.number().default(0.75).description('新 episode 与已有 episode 的相似度达到此值时走合并（版本链），而不是新建。'),
    versionRetentionDays: Schema.number().default(30).description('版本链中旧版本保留天数，超期由清理任务删除（最新版本永不删除）。'),
  }).description('复发门控与巩固。'),

  retrieval: Schema.object({
    recallTopK: Schema.number().default(8).description('memory_recall 返回条数。'),
    digestMaxChars: Schema.number().default(1400).description('常驻摘要的最大字符数（约 400 token）。'),
    digestMaxFacts: Schema.number().default(12).description('常驻摘要里最多放几条事实。'),
  }).description('检索与注入。'),

  injection: Schema.object({
    mode: Schema.string().default('digest').description('digest=只放常驻摘要；auto=另外在每轮首步注入相关记忆（会进入会话历史）；off=只用工具。'),
    maxChars: Schema.number().default(1200).description('单次注入的最大字符数。'),
  }).description('上下文入口。'),

  llm: Schema.object({
    provider: Schema.string().default('').description('留空则跟随当前会话模型。'),
    model: Schema.string().default('').description('留空则跟随当前会话模型。'),
    maxTokens: Schema.number().default(1200).description('单次巩固请求的输出上限。'),
  }).description('巩固所用的模型。'),

  limits: Schema.object({
    maxTurns: Schema.number().default(6000).description('每个工作区保留的回合索引上限，超出按时间淘汰。'),
    maxNodes: Schema.number().default(4000).description('每个工作区保留的记忆节点上限。'),
    backfillMaxTurns: Schema.number().default(60).description('/memory on 时最多回填本会话最近多少轮。'),
  }).description('容量与淘汰。'),

  debug: Schema.boolean().default(false).description('输出调试日志。'),
})
