/**
 * DSH 接线层：把纯逻辑的 engine 接到 DSH 的扩展点上。
 *
 * 本文件是唯一直接调用 DSH API 的地方（index.js 只负责注入 defineDomain）。
 * 结构：
 *   makeLogger / workspaceOf / isSubagent           —— 小工具
 *   createLlm                                       —— ctx.llm 适配器
 *   wire()                                          —— 全部注册都在这里
 *     boot()                                        —— 打开 domain、初始化 embedder/engine、注册 projection
 *     session/event 监听                             —— 维护回合缓冲，turn/end 时摄取
 *     /memory 与 /remember 命令                       —— 含 config 子命令（客户端面板读取用）
 *     memory_recall 工具                              —— 模型侧按需检索
 *     agent/created / agent/disposed                 —— per-agent 摘要 section 与可选逐轮注入
 *     ctx.effect 清理                                —— 卸载时停钩子、关存储、刷计数器
 *
 * 三个容易踩的 DSH 约束（都在这里体现）：
 * - agent.ctx 上的注册不会随插件卸载自动清理，必须自己存 disposer 并在两处释放
 * - 不要在 agent/request 里改消息；要在 agent/pre-step 里改，且重写时必须 spread decision
 * - 不要 append 新事件类型；开关状态从已有的 command/run 派生
 */
import { randomUUID } from 'node:crypto'
import { createMemoryDomain } from './domain.js'
import { createStore } from './store.js'
import { createEmbedder } from './embed/index.js'
import { createEngine } from './memory/engine.js'
import { createModelManager, defaultModelDir } from './model-manager.js'
import {
  MODE_PROJECTION_KEY,
  MODE_STATE_VERSION,
  effectiveMode,
  foldMode,
  initModeState,
  modeLabel,
  modeStateSchema,
  parseModeCommand,
} from './memory/mode.js'
import {
  contentToText,
  DEFAULT_SOURCE_KINDS,
  extractTurns,
  isMemoryMessageText,
  isUserAuthored,
  stripHarnessMetadata,
} from './memory/turns.js'
import { isSameOriginRequest } from './util.js'

export const inject = [
  'storageDomain',
  'commands',
  'tools',
  'systemPrompt',
  'sessionProjections',
  'workingDirectory',
  'agents',
  'webServer',
]

const SECTION_ORDER = 7000
const SECTION_NAME = 'memory:recmem-digest'

function makeLogger(ctx, config) {
  let base = console
  try {
    base = typeof ctx.logger === 'function' ? ctx.logger('memory-recmem') : ctx.logger ?? console
  } catch {
    base = console
  }
  return {
    info: (...args) => {
      if (config.debug) base.info?.(...args)
    },
    warn: (...args) => base.warn?.(...args),
  }
}

/** 兼容 Node (req,res) 与 Fetch (Request)=>Response 两种宿主实现。 */
function respond(response, status, payload) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  if (response && typeof response.writeHead === 'function') {
    response.writeHead(status, headers)
    response.end(body)
    return undefined
  }
  return new Response(body, { status, headers })
}

function workspaceOf(ctx, session) {  try {
    const dir = ctx.workingDirectory.get(session)
    if (dir) return dir
  } catch {
    /* service may not be ready for this session yet */
  }
  return session?.header?.cwd ?? 'unknown'
}

function isSubagent(session) {
  const header = session?.header ?? {}
  return header.origin === 'subagent' || Number(header.delegationDepth ?? 0) > 0
}

function createLlm({ ctx, config }) {
  return {
    async complete({ system, user, sessionId, signal, maxTokens }) {
      const llm = ctx.get('llm')
      if (!llm) throw new Error('llm service is unavailable')

      const agent = sessionId ? ctx.agents.get(sessionId) : undefined
      const selection =
        agent?.model?.current?.() ??
        ctx.get('agentDefaultModel')?.currentSelection?.() ??
        undefined
      const provider = config.llm?.provider || selection?.provider
      const model = config.llm?.model || selection?.model
      if (!provider || !model) throw new Error('no model selected for memory consolidation')

      const messages = [{ role: 'user', content: [{ type: 'text', text: String(user ?? '') }] }]
      let text = ''
      let usageTokens = 0
      let finishReason = 'unknown'
      for await (const chunk of llm.stream({
        provider,
        model,
        messages,
        ...(system ? { system } : {}),
        maxTokens: maxTokens ?? 1200,
        ...(signal ? { signal } : {}),
      })) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'usage') usageTokens += chunk.usage?.totalTokens ?? 0
        else if (chunk.type === 'finish') finishReason = chunk.reason?.kind ?? 'unknown'
      }
      if (finishReason === 'max-tokens' || finishReason === 'error') {
        throw new Error(`model finished with ${finishReason}`)
      }
      return { text, usageTokens, finishReason }
    },
  }
}

export function wire(ctx, config, { defineDomain }) {
  if (!config.enabled) return
  const memoryDomain = createMemoryDomain(defineDomain)
  const allowedSourceKinds =
    Array.isArray(config.ingest?.sourceKinds) && config.ingest.sourceKinds.length > 0
      ? config.ingest.sourceKinds
      : DEFAULT_SOURCE_KINDS

  const log = makeLogger(ctx, config)
  const modelManager = createModelManager({
    dir: config.model?.dir || defaultModelDir(),
    baseUrl: config.model?.baseUrl,
    logger: log,
  })
  const state = {
    disposed: false,
    ready: null,
    bootError: null,
    engine: null,
    store: null,
    embedder: null,
    mode: null,
    cleanup: [],
    agentDisposers: new Map(),
    buffers: new Map(),
    inflight: new Set(),
  }

  async function boot() {
    const domain = await ctx.storageDomain.open(memoryDomain)
    state.cleanup.push(() => domain.close())

    const store = createStore({ domain, logger: log })
    const { embedder, fallbackReason } = await createEmbedder({ config, logger: log, modelDir: modelManager.dir })
    const llm = createLlm({ ctx, config })
    const engine = createEngine({
      config,
      store,
      embedder,
      llm,
      clock: () => Date.now(),
      logger: log,
    })
    const mode = await ctx.sessionProjections.register({
      key: MODE_PROJECTION_KEY,
      stateSchema: modeStateSchema,
      init: () => initModeState(),
      apply: foldMode,
      stateVersion: MODE_STATE_VERSION,
    })
    state.cleanup.push(() => mode.dispose())

    state.store = store
    state.embedder = embedder
    state.embedderInfo = {
      id: embedder.id,
      model: embedder.modelId ?? '',
      dim: embedder.dim,
      fallbackReason: fallbackReason ?? null,
    }
    state.engine = engine
    state.mode = mode

    await store.setMeta({
      embedderId: embedder.id,
      embedderModel: embedder.modelId,
      dim: embedder.dim,
      createdAt: store.meta().createdAt || Date.now(),
    })

    if (fallbackReason) {
      log.warn(`memory embeddings degraded to "${embedder.id}": ${fallbackReason}`)
    }
    log.info(`memory ready: embedder=${embedder.id} dim=${embedder.dim}`)
  }

  state.ready = boot().catch(error => {
    state.bootError = error
    log.warn(`memory plugin failed to initialize: ${error?.message ?? error}`)
    throw error
  })

  /** 模型下载完成后热切换 embedding，不需要重启插件。 */
  async function activateDownloadedModel() {
    if (!state.engine) return
    const { embedder: next, fallbackReason } = await createEmbedder({
      config,
      logger: log,
      modelDir: modelManager.dir,
    })
    if (!fallbackReason) {
      state.engine.setEmbedder(next)
      state.embedderInfo = { id: next.id, model: next.modelId ?? '', dim: next.dim, fallbackReason: null }
      log.info(`embedding model activated: ${next.modelId}`)
    }
  }

  // 设置页用的 HTTP 路由（与 bili-scroll 同一套路：client 直接 fetch）。
  // 同时兼容 Node 风格 (req, res) 与 Fetch 风格 (Request) => Response 两种宿主实现。
  ctx.effect(
    () =>
      ctx.webServer.register({
        path: '/api/memory-recmem',
        handler: async (request, response) => {
          const pathname = String(request?.url ?? '').split('?')[0]
          const method = String(request?.method ?? 'GET').toUpperCase()
          let status = 200
          let payload
          // 同源校验：浏览器里任意网页都能 fetch 这个路由，默认必须挡住
          if (!isSameOriginRequest(request?.headers)) {
            status = 403
            payload = { ok: false, error: 'forbidden: cross-origin request' }
            return respond(response, status, payload)
          }
          try {
            if (method === 'GET' && pathname === '/api/memory-recmem/status') {
              payload = {
                ok: true,
                ...modelManager.status(),
                embedder: state.embedderInfo ?? null,
                degradedReason: state.embedderInfo?.fallbackReason ?? null,
              }
            } else if (method === 'POST' && pathname === '/api/memory-recmem/download') {
              payload = { ok: true, ...modelManager.status() }
              void modelManager
                .download()
                .then(async () => {
                  if (modelManager.status().installed) await activateDownloadedModel()
                })
                .catch(error => log.warn(`model download task failed: ${error?.message ?? error}`))
            } else {
              status = 404
              payload = { ok: false, error: 'not found' }
            }
          } catch (error) {
            status = 500
            payload = { ok: false, error: String((error && error.message) || error) }
          }

          const body = JSON.stringify(payload)
          return respond(response, status, body)
        },
      }),
    'memory-recmem: /api/memory-recmem route',
  )

  function track(promise) {
    const p = promise.catch(error => log.warn(`memory task failed: ${error?.message ?? error}`))
    state.inflight.add(p)
    p.finally(() => state.inflight.delete(p))
    return p
  }

  async function whenReady() {
    await state.ready
    if (state.disposed) throw new Error('memory plugin is disposed')
    return state
  }

  function modeOf(session) {
    let mode = 'auto'
    try {
      mode = state.mode.stateOf(session).mode
    } catch {
      /* session not announced yet */
    }
    return { mode, effective: effectiveMode(mode, config.defaultEnabled) }
  }

  async function ingestBuffered(session, turn, ts, userParts, assistantParts) {
    if (state.disposed) return
    if (!config.includeSubagents && isSubagent(session)) return
    if (modeOf(session).effective !== 'on') return
    if (!userParts.length) return

    const sessionId = String(session.id)
    const workspace = workspaceOf(ctx, session)
    try {
      const result = await state.engine.ingestTurn({
        workspace,
        sessionId,
        turn,
        ts,
        userText: userParts.join('\n'),
        assistantText: assistantParts.join('\n'),
      })
      if (result.ok) {
        const total = state.store.turnsOf(workspace).length
        if (total > 0 && total % 200 === 0) {
          void state.engine.prune(workspace).catch(() => {})
        }
      }
      log.info(`ingest turn ${turn} of ${sessionId}: ${result.ok ? 'ok' : result.reason}`)
    } catch (error) {
      log.warn(`ingest failed: ${error?.message ?? error}`)
    }
  }

  // ---- 会话事件：维护回合缓冲，turn/end 时摄取 ----
  ctx.on('session/event', (session, event) => {
    if (state.disposed || !event || !session) return
    const id = String(session.id)
    switch (event.type) {
      case 'turn/start': {
        state.buffers.set(id, { turn: event.data?.turn ?? 0, ts: event.time ?? 0, user: [], assistant: [] })
        break
      }
      case 'user/message': {
        if (!isUserAuthored(event.data, allowedSourceKinds)) break
        const text = stripHarnessMetadata(contentToText(event.data?.content))
        if (!text || isMemoryMessageText(text)) break
        const buf = state.buffers.get(id) ?? { turn: 0, ts: event.time ?? 0, user: [], assistant: [] }
        buf.user.push(text)
        state.buffers.set(id, buf)
        break
      }
      case 'assistant/message': {
        const text = contentToText(event.data?.message?.content)
        if (!text) break
        const buf = state.buffers.get(id) ?? { turn: event.data?.turn ?? 0, ts: event.time ?? 0, user: [], assistant: [] }
        buf.assistant.push(text)
        state.buffers.set(id, buf)
        break
      }
      case 'turn/end': {
        const buf = state.buffers.get(id)
        state.buffers.delete(id)
        if (!buf) break
        track(whenReady().then(() => ingestBuffered(session, buf.turn, buf.ts, buf.user, buf.assistant)))
        break
      }
      default:
        break
    }
  })

  // ---- 命令：/memory 与 /remember ----
  ctx.commands.register({
    name: 'memory',
    description: '本会话的长时记忆开关：/memory on | off | auto | stats',
    handler: async invocation => {
      const raw = String(invocation.rawInput ?? '').trim()
      const words = raw.toLowerCase().split(/\s+/)

      // 客户端面板读取用的结构化状态
      if (words[0] === 'config') {
        try {
          const s = await whenReady()
          const session = invocation.agent.session
          const workspace = workspaceOf(ctx, session)
          const project = s.store.getSettings(workspace)
          const { mode, effective } = modeOf(session)
          return {
            kind: 'success',
            text: JSON.stringify({
              workspace,
              mode,
              effective,
              rawRecall: project.rawRecall,
              enabled: project.enabled,
              turns: s.store.turnsOf(workspace).length,
              nodes: s.store.nodesOf(workspace).length,
              modelInstalled: modelManager.status().installed,
              modelError: modelManager.status().error || '',
              embedder: { id: state.embedderInfo?.id ?? '', model: state.embedderInfo?.model ?? '' },
              degraded: Boolean(state.embedderInfo?.fallbackReason),
              degradedReason: state.embedderInfo?.fallbackReason ?? '',
            }),
          }
        } catch (error) {
          return { kind: 'error', text: `记忆插件尚未就绪：${error?.message ?? error}` }
        }
      }

      // 项目级设置：/memory raw on|off、/memory project on|off
      if (words[0] === 'raw' || words[0] === 'project') {
        try {
          const s = await whenReady()
          const session = invocation.agent.session
          const workspace = workspaceOf(ctx, session)
          const value = words[1]
          if (value !== 'on' && value !== 'off') {
            return { kind: 'error', text: `用法：/memory ${words[0]} on | off` }
          }
          const patch = words[0] === 'raw' ? { rawRecall: value === 'on' } : { enabled: value === 'on' }
          await s.store.putSettings(workspace, patch)
          const label = words[0] === 'raw' ? '原始回合召回' : '本项目记忆'
          return { kind: 'success', text: `${label}已${value === 'on' ? '开启' : '关闭'}（项目级，立即生效）。` }
        } catch (error) {
          return { kind: 'error', text: `记忆插件尚未就绪：${error?.message ?? error}` }
        }
      }

      const parsed = parseModeCommand(raw)
      if (parsed.kind === 'invalid') {
        return {
          kind: 'error',
          text: `未知参数「${parsed.raw}」。可用：/memory on、/memory off、/memory auto、/memory stats`,
        }
      }

      if (parsed.kind === 'set') {
        // command/run 已经由框架写入会话日志，开关状态会自动生效（含重开与 fork）
        if (parsed.mode === 'on') {
          track(backfill(invocation.agent.session))
        }
        const text =
          parsed.mode === 'on'
            ? '本会话记忆已开启：会索引对话，并在需要时提供项目记忆。'
            : parsed.mode === 'off'
              ? '本会话记忆已关闭：不写入、不读取，也不产生模型调用。'
              : '本会话记忆已恢复为跟随全局默认。'
        return { kind: 'success', text }
      }

      try {
        const s = await whenReady()
        const session = invocation.agent.session
        const workspace = workspaceOf(ctx, session)
        const { mode, effective } = modeOf(session)
        const stats = s.engine.stats()
        const nodes = s.store.nodesOf(workspace)
        const lines = [
          `记忆状态：${modeLabel(mode, config.defaultEnabled)}`,
          `记忆池：${workspace}`,
          (() => {
            const project = s.store.getSettings(workspace)
            return `项目设置：${project.enabled ? '已启用' : '已停用'}　raw 召回：${project.rawRecall ? '开' : '关'}`
          })(),
          `已索引回合：${s.store.turnsOf(workspace).length}　记忆条目：${nodes.length}（钉住 ${nodes.filter(n => n.kind === 'pinned').length}／事实 ${nodes.filter(n => n.kind === 'semantic').length}／经历 ${nodes.filter(n => n.kind === 'episodic').length}）`,
          `嵌入模型：${stats.embedder.id} · ${stats.embedder.model} · ${stats.embedder.dim} 维`,
        ]
        if (invocation.rawInput.trim().toLowerCase() === 'stats') {
          lines.push(
            `巩固：尝试 ${stats.gateAttempts} 次／命中 ${stats.gateHits} 次／完成 ${stats.consolidations} 次／失败 ${stats.consolidationFailures} 次`,
            `合并：尝试 ${stats.mergeAttempts} 次／接受 ${stats.mergeAccepted} 次／失败 ${stats.mergeFailures} 次`,
            `召回：${stats.recallCalls} 次　LLM token：${stats.llmTokens}`,
          )
        }
        return { kind: 'success', text: lines.join('\n') }
      } catch (error) {
        return { kind: 'error', text: `记忆插件尚未就绪：${error?.message ?? error}` }
      }
    },
  })

  ctx.commands.register({
    name: 'remember',
    description: '钉住一条长期有效的事实：/remember <内容>',
    handler: async invocation => {
      const text = String(invocation.rawInput ?? '').trim()
      if (!text) return { kind: 'error', text: '用法：/remember <要长期记住的事实>' }
      try {
        const s = await whenReady()
        const session = invocation.agent.session
        const workspace = workspaceOf(ctx, session)
        const result = await s.engine.remember({ workspace, text, sessionId: String(session.id) })
        if (!result.ok) {
          return { kind: 'error', text: `没能保存：${result.reason}` }
        }
        return { kind: 'success', text: result.duplicate ? '这条事实已经在记忆里了。' : '已钉住，今后该项目的会话会带上它。' }
      } catch (error) {
        return { kind: 'error', text: `记忆插件尚未就绪：${error?.message ?? error}` }
      }
    },
  })

  // 打开记忆时，把本会话已经发生的回合补进来（日志是事实源，晚开也不丢）
  async function backfill(session) {
    try {
      await whenReady()
      if (!config.includeSubagents && isSubagent(session)) return
      const maxTurns = config.limits?.backfillMaxTurns ?? 60
      const events = session.snapshotEvents(0, session.seq)
      const turns = extractTurns(events, { maxTurns, allowedSourceKinds })
      const workspace = workspaceOf(ctx, session)
      const sessionId = String(session.id)
      for (const turn of turns) {
        await state.engine.ingestTurn({
          workspace,
          sessionId,
          turn: turn.turn,
          ts: turn.ts,
          userText: turn.userText,
          assistantText: turn.assistantText,
        })
      }
      log.info(`backfilled ${turns.length} turn(s) for ${sessionId}`)
    } catch (error) {
      log.warn(`backfill failed: ${error?.message ?? error}`)
    }
  }

  // ---- 工具：memory_recall ----
  ctx.tools.register({
    name: 'memory_recall',
    description:
      "Search this project's long-term memory (pinned constraints, extracted facts, and past episode summaries) for context relevant to a question. Use it when prior sessions may already know something about this project.",
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you need to recall, in natural language.' },
        limit: { type: 'number', description: 'Maximum number of memories to return (1-15). Default 8.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          count: { type: 'number' },
        },
        required: ['text', 'count'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    execute: async (args, exec) => {
      const agent = exec.agent
      if (!agent) return { text: '没有可用的会话上下文，无法检索记忆。', count: 0 }
      try {
        const s = await whenReady()
        const session = agent.session
        if (modeOf(session).effective !== 'on') {
          return { text: '本会话未开启长时记忆。/memory on 可以开启。', count: 0 }
        }
        const query = String(args?.query ?? '').trim()
        if (!query) return { text: 'query 不能为空。', count: 0 }
        const limit = Math.min(15, Math.max(1, Number(args?.limit ?? config.retrieval?.recallTopK ?? 8)))
        const workspace = workspaceOf(ctx, session)
        const items = await s.engine.recall({ workspace, query, limit })
        return { text: s.engine.formatRecall(items), count: items.length }
      } catch (error) {
        return { text: `记忆检索失败：${error?.message ?? error}`, count: 0 }
      }
    },
  })

  // ---- 每个 agent：常驻摘要 section（可选逐轮注入） ----
  ctx.on('agent/created', async payload => {
    const agent = payload?.agent
    if (!agent) return
    try {
      await whenReady()
    } catch {
      return
    }
    if (state.disposed) return

    const session = agent.session
    const workspace = workspaceOf(ctx, session)
    const disposers = []

    disposers.push(
      agent.ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: SECTION_ORDER,
        text: () => {
          if (state.disposed) return ''
          if (modeOf(session).effective !== 'on') return ''
          try {
            const digest = state.engine.digestSync(workspace)
            return digest ? `<memory-digest>\n${digest}\n</memory-digest>` : ''
          } catch {
            return ''
          }
        },
      }),
    )

    if (config.injection?.mode === 'auto') {
      disposers.push(
        agent.ctx.on('agent/pre-step', async (payloadStep, next) => {
          const decision = await next()
          try {
            if (decision.kind !== 'enter') return decision
            if (payloadStep.step !== 0) return decision
            if (modeOf(session).effective !== 'on') return decision
            const query = [...(payloadStep.messages ?? [])]
              .reverse()
              .map(m => contentToText(m.content))
              .find(text => text && !isMemoryMessageText(text))
            if (!query) return decision
            const text = await state.engine.injectionFor({
              workspace,
              query,
              sessionId: String(session.id),
              maxChars: config.injection?.maxChars ?? 1200,
            })
            if (!text) return decision
            const message = {
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text }],
              source: { kind: 'user' },
            }
            return { ...decision, messages: [message, ...decision.messages] }
          } catch {
            return decision
          }
        }),
      )
    }

    state.agentDisposers.set(String(agent.id), () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* already disposed */
        }
      }
    })
  })

  ctx.on('agent/disposed', payload => {
    const agent = payload?.agent
    if (!agent) return
    const dispose = state.agentDisposers.get(String(agent.id))
    if (dispose) {
      dispose()
      state.agentDisposers.delete(String(agent.id))
    }
    state.buffers.delete(String(agent.id))
  })

  // ---- 卸载：停钩子、关存储、刷计数器 ----
  ctx.effect(() => () => {
    state.disposed = true
    for (const dispose of state.agentDisposers.values()) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
    state.agentDisposers.clear()
    const shutdown = Promise.allSettled([
      ...state.cleanup.map(fn => Promise.resolve().then(fn)),
      ...state.inflight,
    ])
    return shutdown.then(() => undefined)
  })
}
