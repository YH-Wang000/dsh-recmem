/** 和 @deepseek-ai/dsh-storage-domain 的 Domain/KvTable 同形状的内存实现。 */
export function createFakeDomain({ initialGlobal } = {}) {
  const tables = new Map()
  let global = structuredClone(
    initialGlobal ?? {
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
  )

  function table(name) {
    let rows = tables.get(name)
    if (!rows) {
      rows = new Map()
      tables.set(name, rows)
    }
    return {
      get: key => rows.get(key),
      has: key => rows.has(key),
      entries: () => rows.entries(),
      keys: () => rows.keys(),
      get size() {
        return rows.size
      },
      async put(key, value) {
        rows.set(key, structuredClone(value))
      },
      async delete(key) {
        return rows.delete(key)
      },
      async deleteMany(keys) {
        let n = 0
        for (const k of keys) if (rows.delete(k)) n++
        return n
      },
      async update(key, fn) {
        const next = fn(rows.get(key))
        rows.set(key, structuredClone(next))
        return next
      },
    }
  }

  return {
    name: 'fake',
    table,
    global: {
      get: () => global,
      set: async value => {
        global = structuredClone(value)
      },
    },
    close: async () => {},
  }
}

/**
 * 可控 embedding：含 pnpm 的文本走 [1,0]，其余走 [0,1]。
 * 用于验证门控的"相似即聚类"行为，不依赖真实模型。
 */
export function createKeywordEmbedder({ keyword = 'pnpm', dim = 8 } = {}) {
  function vecFor(text) {
    const v = new Float32Array(dim)
    if (String(text).toLowerCase().includes(keyword)) v[0] = 1
    else v[1] = 1
    return v
  }
  return {
    id: 'fake',
    modelId: `fake-${keyword}`,
    dim,
    countTokens: text => String(text).length,
    async warmup() {},
    async embed(texts) {
      return texts.map(vecFor)
    },
  }
}

/** 按顺序回放 LLM 回复；值是 Error 时抛出。 */
export function createQueuedLlm(script) {
  const queue = [...script]
  const calls = []
  return {
    calls,
    async complete(request) {
      calls.push(request)
      const next = queue.shift()
      if (next === undefined) throw new Error('no more scripted responses')
      if (next instanceof Error) throw next
      return typeof next === 'function' ? next(request) : next
    },
  }
}

export function baseConfig(overrides = {}) {
  return {
    enabled: true,
    defaultEnabled: true,
    includeSubagents: false,
    embedding: { provider: 'lexical', queryMaxTokens: 128, ingestMaxTokens: 256, lexicalDim: 256 },
    consolidation: {
      simThreshold: 0.5,
      countThreshold: 3,
      maxClusterTurns: 12,
      cooldownMs: 0,
      maxEpisodes: 3,
      maxFacts: 8,
    },
    retrieval: { recallTopK: 8, digestMaxChars: 1400, digestMaxFacts: 12 },
    injection: { mode: 'digest', maxChars: 1200 },
    llm: { provider: '', model: '', maxTokens: 1200 },
    limits: { maxTurns: 6000, maxNodes: 4000, backfillMaxTurns: 60 },
    debug: false,
    ...overrides,
  }
}
