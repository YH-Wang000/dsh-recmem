/**
 * 记忆引擎：摄取 → 门控 → 巩固（含合并）→ 召回。
 *
 * 这是唯一知道"算法"的地方，且**不依赖 DSH**：存储、embedding、LLM、时钟
 * 全部注入，因此可以被 node:test 完整覆盖（tests/engine.test.js）。
 *
 * 写入顺序是不能改的约束：
 *
 *   ingestTurn:
 *     1. 先查重（sessionId#turn 幂等）
 *     2. embedding
 *     3. **先写入 raw 回合**（store.putTurn）——此后任何失败都不会丢原文
 *     4. 门控：同 workspace、未巩固、相似度 ≥ simThreshold 的回合数
 *     5. 达到 countThreshold 才异步巩固（不阻塞对话）
 *
 *   consolidate:
 *     1. LLM 生成 episodes → 严格校验；失败/空数组只记失败计数，**不写半成品**
 *     2. 逐条 episode：先找相似旧版本 → 有则 LLM 合并，**先写新版本，再标记旧版本**
 *        这样新写失败时旧版本仍然存活（版本链的核心安全性质）
 *     3. 语义精炼：以 episode 为参照，回收被压缩的细节
 *     4. 标记 cluster 已巩固（原始回合保留，只是不再参与门控）
 *
 * 对应论文的三层：turns = subconscious，episodic node = L2，semantic node = L3。
 * 与论文的差异见 docs/PAPER.md。
 */
import { clampText, sha1Hex } from '../util.js'
import { cosine, encodeVec } from '../vec.js'
import { selectRelevant, topK } from './gate.js'
import { composeTurnText, turnKey } from './turns.js'
import {
  buildEpisodicPrompt,
  buildMergePrompt,
  buildSemanticPrompt,
  EPISODIC_SYSTEM,
  MERGE_SYSTEM,
  parseEpisodes,
  parseFacts,
  parseMerge,
  SEMANTIC_SYSTEM,
} from './prompts.js'
import { digestHash, renderDigest, renderInjection, renderRecall } from './render.js'

const NODE_IMPORTANCE = { pinned: 1, semantic: 0.7, episodic: 0.4 }

function nodeId(workspace, kind, text) {
  return `n_${sha1Hex(`${workspace}\u0000${kind}\u0000${text}`, 16)}`
}

/**
 * 记忆引擎：不依赖 DSH，所有外部能力（存储、embedding、LLM、时钟）都注入。
 * 这样它可以被 node:test 完整覆盖，DSH 里只负责接线。
 */
export function createEngine({ config, store, embedder, llm, clock = () => Date.now(), logger }) {
  // embedding 可以在线替换：模型下载完成后由 wiring 调用 setEmbedder，
  // 不必重启插件，也不必重建已有向量（dim 相同才替换）。
  let activeEmbedder = embedder
  const pending = new Set()
  const lastConsolidationAt = new Map()
  const lastInjected = new Map()

  function track(promise) {
    const p = promise.catch(error => logger?.warn?.(`memory task failed: ${error?.message ?? error}`))
    pending.add(p)
    p.finally(() => pending.delete(p))
    return p
  }

  async function drain() {
    while (pending.size > 0) await Promise.allSettled([...pending])
  }

  const consolidateCfg = config.consolidation ?? {}
  const retrieveCfg = config.retrieval ?? {}

  function aliveNodes(workspace, kinds) {
    return store.nodesOf(workspace).filter(n => !n.supersededBy && (!kinds || kinds.includes(n.kind)))
  }

  function cooldownOk(workspace) {
    if (!lastConsolidationAt.has(workspace)) return true
    const last = lastConsolidationAt.get(workspace)
    return clock() - last >= (consolidateCfg.cooldownMs ?? 180000)
  }

  async function embedTexts(texts, maxTokens) {
    return activeEmbedder.embed(texts, { maxTokens: maxTokens ?? config.embedding?.ingestMaxTokens ?? 256 })
  }

  async function writeNode({ workspace, kind, text, vec, ts, refs = [], source = 'consolidation', chainId, version = 1 }) {
    const id = nodeId(workspace, kind, text)
    if (store.nodesOf(workspace).some(n => n.id === id)) return null
    const node = {
      id,
      workspace,
      kind,
      text: clampText(text, 4000),
      ts: ts ?? clock(),
      importance: NODE_IMPORTANCE[kind] ?? 0.5,
      vec: encodeVec(vec),
      dim: vec.length,
      embedModel: activeEmbedder.modelId,
      refs,
      supersededBy: '',
      chainId: chainId ?? id,
      version,
      source,
    }
    await store.putNode(node)
    return node
  }

  /**
   * 摄取一个回合。顺序很关键：先落 raw（turns），任何后续失败都不会丢原始回合。
   */
  async function ingestTurn({ workspace, sessionId, turn, ts, userText, assistantText }) {
    if (!userText || !String(userText).trim()) return { ok: false, reason: 'empty' }
    if (!store.getSettings(workspace).enabled) return { ok: false, reason: 'disabled' }
    const key = turnKey(sessionId, turn)
    if (store.hasTurn(key)) return { ok: false, reason: 'duplicate' }

    const text = composeTurnText(userText, assistantText)
    let vec
    try {
      ;[vec] = await embedTexts([text])
    } catch (error) {
      logger?.warn?.(`embedding failed for ${key}: ${error?.message ?? error}`)
      return { ok: false, reason: 'embed-failed' }
    }

    const rec = {
      key,
      workspace,
      sessionId,
      turn,
      ts: ts ?? clock(),
      text: clampText(text, 4000),
      tokens:
        typeof activeEmbedder.countTokens === 'function'
          ? activeEmbedder.countTokens(text, config.embedding?.ingestMaxTokens ?? 256)
          : 0,
      vec: encodeVec(vec),
      dim: vec.length,
      embedModel: activeEmbedder.modelId,
      consolidated: false,
    }
    await store.putTurn(rec)

    const threshold = consolidateCfg.simThreshold ?? 0.62
    const countThreshold = consolidateCfg.countThreshold ?? 5
    store.bump('gateAttempts')
    const related = store.turnsOf(workspace).filter(
      t => t.key !== key && !t.consolidated && cosine(vec, store.vecOf(t)) >= threshold,
    )

    if (related.length + 1 >= countThreshold && cooldownOk(workspace)) {
      store.bump('gateHits')
      const cluster = [...related, rec]
        .sort((a, b) => a.ts - b.ts)
        .slice(-(consolidateCfg.maxClusterTurns ?? 12))
      lastConsolidationAt.set(workspace, clock())
      track(consolidate(workspace, cluster, sessionId))
      return { ok: true, related: related.length, consolidating: true }
    }

    return { ok: true, related: related.length, consolidating: false }
  }

  async function consolidate(workspace, cluster, sessionId) {
    const maxEpisodes = consolidateCfg.maxEpisodes ?? 3
    const maxFacts = consolidateCfg.maxFacts ?? 8

    let episodeResult
    try {
      episodeResult = await llm.complete({
        system: EPISODIC_SYSTEM,
        user: buildEpisodicPrompt(cluster, { maxEpisodes }),
        sessionId,
        maxTokens: config.llm?.maxTokens ?? 1200,
      })
    } catch (error) {
      store.bump('consolidationFailures')
      logger?.warn?.(`episodic generation failed: ${error?.message ?? error}`)
      return { ok: false, reason: 'llm-failed' }
    }
    store.bump('llmTokens', episodeResult.usageTokens ?? 0)

    const parsed = parseEpisodes(episodeResult.text, { maxEpisodes })
    if (!parsed.ok || parsed.items.length === 0) {
      // P0-1 修复：不删 raw、不写半成品；只是本次不巩固
      store.bump('consolidationFailures')
      logger?.warn?.(`episodic generation rejected: ${parsed.reason ?? 'empty'}`)
      return { ok: false, reason: parsed.reason ?? 'empty' }
    }

    let episodeVecs
    try {
      episodeVecs = await embedTexts(parsed.items)
    } catch (error) {
      store.bump('consolidationFailures')
      logger?.warn?.(`episode embedding failed: ${error?.message ?? error}`)
      return { ok: false, reason: 'embed-failed' }
    }

    const refs = cluster.map(t => ({ sessionId: t.sessionId, turn: t.turn }))
    const mergeThreshold = consolidateCfg.mergeThreshold ?? 0.75
    const aliveEpisodes = aliveNodes(workspace, ['episodic'])

    for (let i = 0; i < parsed.items.length; i++) {
      const text = parsed.items[i]
      const vec = episodeVecs[i]

      // merge-first：先找最相近的已有 episode，命中则走版本链
      const best = selectRelevant(
        vec,
        aliveEpisodes.map(n => ({ ...n, vec: store.vecOf(n) })),
        { threshold: mergeThreshold, limit: 1 },
      )[0]

      if (best) {
        store.bump('mergeAttempts')
        try {
          const merged = await llm.complete({
            system: MERGE_SYSTEM,
            user: buildMergePrompt(best.text, text),
            sessionId,
            maxTokens: config.llm?.maxTokens ?? 1200,
          })
          store.bump('llmTokens', merged.usageTokens ?? 0)
          const parsedMerge = parseMerge(merged.text)
          if (parsedMerge.ok && parsedMerge.merge) {
            const [mergedVec] = await embedTexts([parsedMerge.episode])
            const node = {
              id: nodeId(workspace, 'episodic', parsedMerge.episode),
              workspace,
              kind: 'episodic',
              text: clampText(parsedMerge.episode, 4000),
              ts: clock(),
              importance: NODE_IMPORTANCE.episodic,
              vec: encodeVec(mergedVec),
              dim: mergedVec.length,
              embedModel: activeEmbedder.modelId,
              refs: [...(best.refs ?? []), ...refs].slice(-24),
              supersededBy: '',
              chainId: best.chainId || best.id,
              version: (best.version || 1) + 1,
              source: 'merge',
            }
            // 关键顺序：先写新版本，再标记旧版本。
            // 新写入失败时旧版本仍然存活，只是这次不合并。
            await store.putNode(node)
            await store.supersede(best.id, node.id)
            store.bump('mergeAccepted')
            continue
          }
          store.bump('mergeFailures')
        } catch (error) {
          store.bump('mergeFailures')
          logger?.warn?.(`episode merge failed, keeping the old version: ${error?.message ?? error}`)
        }
      }

      await writeNode({ workspace, kind: 'episodic', text, vec, ts: clock(), refs })
    }

    // 语义精炼：以 episode 为参照，把被压缩掉的具体细节捞回来
    const oldFacts = aliveNodes(workspace, ['semantic']).slice(-10).map(n => n.text)
    const rawText = cluster
      .map(t => `USER: ${t.userText}${t.assistantText ? `\nASSISTANT: ${t.assistantText}` : ''}`)
      .join('\n\n')
      .slice(0, 8000)

    for (const episode of parsed.items) {
      try {
        const semanticResult = await llm.complete({
          system: SEMANTIC_SYSTEM,
          user: buildSemanticPrompt({ episode, rawText, oldFacts, maxFacts }),
          sessionId,
          maxTokens: config.llm?.maxTokens ?? 1200,
        })
        store.bump('llmTokens', semanticResult.usageTokens ?? 0)
        const facts = parseFacts(semanticResult.text, { maxFacts })
        if (!facts.ok || facts.items.length === 0) continue
        const factVecs = await embedTexts(facts.items)
        for (let i = 0; i < facts.items.length; i++) {
          await writeNode({ workspace, kind: 'semantic', text: facts.items[i], vec: factVecs[i], ts: clock(), refs })
        }
      } catch (error) {
        store.bump('consolidationFailures')
        logger?.warn?.(`semantic refinement failed: ${error?.message ?? error}`)
      }
    }

    // 标记已吸收（不删除原始回合）
    for (const turn of cluster) {
      const current = store.getTurn(turn.key)
      if (current) await store.putTurn({ ...current, consolidated: true })
    }

    store.bump('consolidations')
    return { ok: true, episodes: parsed.items.length }
  }

  /** 用户手动钉住一条事实：不过门控、永久保留。 */
  async function remember({ workspace, text, sessionId }) {
    const clean = String(text ?? '').trim()
    if (!clean) return { ok: false, reason: 'empty' }
    if (clean.length > 1200) return { ok: false, reason: 'too-long' }
    const id = nodeId(workspace, 'pinned', clean)
    if (store.nodesOf(workspace).some(n => n.id === id)) return { ok: true, duplicate: true, id }
    const [vec] = await embedTexts([clean])
    await writeNode({
      workspace,
      kind: 'pinned',
      text: clean,
      vec,
      ts: clock(),
      refs: sessionId ? [{ sessionId, turn: 0 }] : [],
      source: 'user',
    })
    return { ok: true, id }
  }

  async function recall({ workspace, query, limit }) {
    const topKCount = Math.max(1, limit ?? retrieveCfg.recallTopK ?? 8)
    let vec
    try {
      ;[vec] = await activeEmbedder.embed([String(query ?? '')], {
        maxTokens: config.embedding?.queryMaxTokens ?? 128,
      })
    } catch (error) {
      logger?.warn?.(`recall embedding failed: ${error?.message ?? error}`)
      return []
    }

    const settings = store.getSettings(workspace)
    const candidates = aliveNodes(workspace).map(n => ({ ...n, vec: store.vecOf(n) }))
    // 论文的 raw 层：默认不参与召回（延迟与噪音），可按项目打开
    if (settings.rawRecall) {
      for (const t of store.turnsOf(workspace)) {
        candidates.push({ id: t.key, kind: 'turn', text: t.text, ts: t.ts, vec: store.vecOf(t) })
      }
    }

    const scored = topK(vec, candidates, topKCount)
    store.bump('recallCalls')
    return scored
      .filter(item => item.score >= 0.3)
      .map(item => ({
        kind: item.kind,
        text: item.text,
        score: Number(item.score.toFixed(3)),
        ts: item.ts,
      }))
  }

  function digestSync(workspace, options = {}) {
    const nodes = aliveNodes(workspace)
    const pinned = nodes.filter(n => n.kind === 'pinned').sort((a, b) => b.ts - a.ts)
    const semantic = nodes
      .filter(n => n.kind === 'semantic')
      .sort((a, b) => b.importance - a.importance || b.ts - a.ts)
    const episodic = nodes.filter(n => n.kind === 'episodic').sort((a, b) => b.ts - a.ts)
    return renderDigest(
      { pinned, semantic, episodic },
      {
        maxChars: options.maxChars ?? retrieveCfg.digestMaxChars ?? 1400,
        maxFacts: options.maxFacts ?? retrieveCfg.digestMaxFacts ?? 12,
      },
    )
  }

  /** 逐轮注入用：检索 + 去重（同一会话同一内容不重复注入）。 */
  async function injectionFor({ workspace, query, sessionId, maxChars }) {
    const items = await recall({ workspace, query, limit: 6 })
    if (items.length === 0) return ''
    const text = renderInjection(items, { maxChars: maxChars ?? config.injection?.maxChars ?? 1200 })
    const hash = digestHash(text)
    if (lastInjected.get(sessionId) === hash) return ''
    lastInjected.set(sessionId, hash)
    return text
  }

  function formatRecall(items) {
    return renderRecall(items)
  }

  function stats() {
    return {
      ...store.counters,
      embedder: { id: activeEmbedder.id, model: activeEmbedder.modelId, dim: activeEmbedder.dim },
      size: store.size(),
    }
  }

  async function prune(workspace) {
    const removed = await store.prune(workspace, config.limits ?? {})
    const versions = await store.gcVersions(workspace, {
      retentionDays: consolidateCfg.versionRetentionDays ?? 30,
      now: clock(),
    })
    return { ...removed, versions }
  }

  return {
    ingestTurn,
    consolidate,
    remember,
    recall,
    digestSync,
    injectionFor,
    formatRecall,
    stats,
    prune,
    drain,
    /** 模型下载完成后热替换；维度不同的旧向量不会被误用（cosine 长度不等返回 0）。 */
    setEmbedder(next) {
      if (!next) return false
      activeEmbedder = next
      return true
    },
  }
}
