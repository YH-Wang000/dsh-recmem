/**
 * domain 之上的一层薄封装：键映射、内存缓存、计数器、容量淘汰、版本清理。
 *
 * 读是同步的（domain 打开时已把记录读进内存），写是先落盘再返回。
 * 对上层隐藏三个细节：
 *   1. 逻辑键 → 安全键（per-record 只接受 [a-zA-Z0-9_-]）
 *   2. base64 向量 → Float32Array 的惰性解码与缓存
 *   3. 计数器批量落盘（每 20 次），避免每条记录一次全局写
 */
import { decodeVec } from './vec.js'
import { safeKey } from './util.js'

const FLUSH_EVERY = 20

/**
 * domain 的 per-record 布局要求 key 匹配 `[a-zA-Z0-9_-]+`。
 * 逻辑键（`sessionId#turn`）里含 `#`，必须映射成安全 key 才能落盘。
 */
const storeKey = key => safeKey(key)

/**
 * domain 之上的一层薄封装：
 * - 读走内存（domain 打开时已全部载入），写走 domain（先落盘再返回）
 * - 向量按 key 惰性解码并缓存，避免每次检索都解 base64
 * - 计数器攒在内存里批量落盘，避免每条记录一次全局写
 */
export function createStore({ domain, logger }) {
  const turnsTable = domain.table('turns')
  const nodesTable = domain.table('nodes')
  const settingsTable = domain.table('settings')

  const buckets = new Map() // workspace -> { turns: [], nodes: [] }
  const vecs = new Map() // key -> Float32Array
  const settingsCache = new Map() // workspace -> settings
  const DEFAULT_SETTINGS = { rawRecall: false, enabled: true, updatedAt: 0 }

  const initial = domain.global.get()
  const counters = { ...initial.counters }
  let dirty = 0

  function bucketOf(workspace) {
    let b = buckets.get(workspace)
    if (!b) {
      b = { turns: [], nodes: [] }
      for (const [, rec] of turnsTable.entries()) if (rec.workspace === workspace) b.turns.push(rec)
      for (const [, rec] of nodesTable.entries()) if (rec.workspace === workspace) b.nodes.push(rec)
      buckets.set(workspace, b)
    }
    return b
  }

  function vecOf(rec) {
    const key = rec.key ?? rec.id
    let v = vecs.get(key)
    if (!v) {
      v = decodeVec(rec.vec, rec.dim)
      vecs.set(key, v)
    }
    return v
  }

  function settingsOf(workspace) {
    const cached = settingsCache.get(workspace)
    if (cached) return cached
    const stored = settingsTable.get(storeKey(workspace))
    const value = { ...DEFAULT_SETTINGS, ...(stored ?? {}), workspace }
    settingsCache.set(workspace, value)
    return value
  }

  async function flush() {
    if (dirty === 0) return
    dirty = 0
    const g = domain.global.get()
    await domain.global.set({ ...g, counters: { ...counters } })
  }

  function bump(name, delta = 1) {
    if (typeof counters[name] !== 'number') counters[name] = 0
    counters[name] += delta
    dirty++
    if (dirty >= FLUSH_EVERY) {
      void flush().catch(error => logger?.warn?.(`counter flush failed: ${error?.message ?? error}`))
    }
  }

  async function removeTurn(key) {
    const rec = turnsTable.get(storeKey(key))
    if (!rec) return false
    await turnsTable.delete(storeKey(key))
    const b = bucketOf(rec.workspace)
    b.turns = b.turns.filter(t => t.key !== key)
    buckets.set(rec.workspace, b)
    vecs.delete(key)
    return true
  }

  async function removeNode(id) {
    const rec = nodesTable.get(id)
    if (!rec) return false
    await nodesTable.delete(id)
    const b = bucketOf(rec.workspace)
    b.nodes = b.nodes.filter(n => n.id !== id)
    buckets.set(rec.workspace, b)
    vecs.delete(id)
    return true
  }

  return {
    domain,
    counters,
    bump,
    flush,
    vecOf,
    removeTurn,
    removeNode,

    size() {
      return { turns: turnsTable.size, nodes: nodesTable.size }
    },

    meta() {
      return domain.global.get()
    },

    async setMeta(patch) {
      await domain.global.set({ ...domain.global.get(), ...patch })
    },

    hasTurn(key) {
      return turnsTable.get(storeKey(key)) !== undefined
    },

    getTurn(key) {
      return turnsTable.get(storeKey(key))
    },

    turnsOf(workspace) {
      return bucketOf(workspace).turns
    },

    nodesOf(workspace) {
      return bucketOf(workspace).nodes
    },

    async putTurn(rec) {
      const key = storeKey(rec.key)
      const prev = turnsTable.get(key)
      await turnsTable.put(key, rec)
      const b = bucketOf(rec.workspace)
      const i = b.turns.findIndex(t => t.key === rec.key)
      if (i >= 0) b.turns[i] = rec
      else b.turns.push(rec)
      vecs.delete(rec.key)
      if (!prev) bump('turnsIndexed')
      return rec
    },

    async putNode(node) {
      const prev = nodesTable.get(node.id)
      await nodesTable.put(node.id, node)
      const b = bucketOf(node.workspace)
      const i = b.nodes.findIndex(n => n.id === node.id)
      if (i >= 0) b.nodes[i] = node
      else b.nodes.push(node)
      vecs.delete(node.id)
      if (!prev && node.kind === 'episodic') bump('episodesCreated')
      if (!prev && node.kind === 'semantic') bump('factsExtracted')
      return node
    },

    async supersede(id, byId) {
      const node = nodesTable.get(id)
      if (!node) return undefined
      const next = { ...node, supersededBy: byId }
      await nodesTable.put(id, next)
      const b = bucketOf(next.workspace)
      const i = b.nodes.findIndex(n => n.id === id)
      if (i >= 0) b.nodes[i] = next
      return next
    },

    /** 容量淘汰：保留最近的 turns 和最重要的 nodes（pinned 永不淘汰）。 */
    async prune(workspace, limits) {      const b = bucketOf(workspace)
      const removed = { turns: 0, nodes: 0 }

      if (limits.maxTurns > 0 && b.turns.length > limits.maxTurns) {
        const sorted = [...b.turns].sort((x, y) => x.ts - y.ts)
        const drop = sorted.slice(0, b.turns.length - limits.maxTurns)
        for (const rec of drop) {
          if (await removeTurn(rec.key)) removed.turns++
        }
      }

      const alive = b.nodes.filter(n => !n.supersededBy && n.kind !== 'pinned')
      if (limits.maxNodes > 0 && alive.length > limits.maxNodes) {
        const excess = alive.length - limits.maxNodes
        const sorted = alive.sort((x, y) => (x.importance - y.importance) || (x.ts - y.ts))
        for (const node of sorted.slice(0, excess)) {
          if (await removeNode(node.id)) removed.nodes++
        }
      }

      return removed
    },

    /** 项目级设置（raw 召回 / 是否启用）。读走缓存，写先落盘再更新缓存。 */
    getSettings(workspace) {
      return settingsOf(workspace)
    },

    async putSettings(workspace, patch) {
      const next = { ...settingsOf(workspace), ...patch, workspace, updatedAt: Date.now() }
      await settingsTable.put(storeKey(workspace), next)
      settingsCache.set(workspace, next)
      return next
    },

    /**
     * 版本链清理：只删除"已有后继存活"且超过保留期的旧版本。
     * 最新版本（supersededBy 为空）永远不会被删除，
     * 所以即便新版本写入失败，旧版本仍可检索，不会全丢。
     */
    async gcVersions(workspace, options = {}) {
      const retentionDays = options.retentionDays ?? 30
      const now = options.now ?? Date.now()
      if (retentionDays <= 0) return 0
      const cutoff = now - retentionDays * 86_400_000
      const nodes = bucketOf(workspace).nodes
      const alive = new Set(nodes.filter(n => !n.supersededBy).map(n => n.id))
      let removed = 0
      for (const node of [...nodes]) {
        if (!node.supersededBy) continue
        if (!alive.has(node.supersededBy)) continue
        if (node.ts > cutoff) continue
        if (await removeNode(node.id)) removed++
      }
      return removed
    },
  }
}
