import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '../src/store.js'
import { createEngine } from '../src/memory/engine.js'
import { baseConfig, createFakeDomain, createKeywordEmbedder, createQueuedLlm } from './helpers/fake.js'

function makeEngine({ config = baseConfig(), script = [], clock } = {}) {
  const domain = createFakeDomain()
  const store = createStore({ domain })
  const embedder = createKeywordEmbedder({ keyword: 'pnpm' })
  const llm = createQueuedLlm(script)
  const engine = createEngine({ config, store, embedder, llm, clock: clock ?? (() => 1000) })
  return { domain, store, embedder, llm, engine, config }
}

const turn = (n, userText, assistantText = '') => ({
  workspace: 'E:/proj',
  sessionId: 's1',
  turn: n,
  ts: 1000 + n,
  userText,
  assistantText,
})

test('ingest is idempotent per (session, turn)', async () => {
  const { store, engine } = makeEngine({ script: [] })
  const first = await engine.ingestTurn(turn(1, 'pnpm 锁文件没同步'))
  const second = await engine.ingestTurn(turn(1, 'pnpm 锁文件没同步'))
  assert.equal(first.ok, true)
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'duplicate')
  assert.equal(store.turnsOf('E:/proj').length, 1)
})

test('empty turns are skipped', async () => {
  const { engine } = makeEngine({ script: [] })
  const result = await engine.ingestTurn(turn(1, '   '))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'empty')
})

test('recurrence gate fires only at the threshold and consolidates', async () => {
  const script = [
    { text: '{"episodes": ["用户多次遇到 pnpm 依赖安装问题，最终确认需要手动同步锁文件。"]}', usageTokens: 100 },
    { text: '{"facts": ["改完 package.json 后必须执行 pnpm install --lockfile-only。"]}', usageTokens: 50 },
  ]
  const { store, engine, llm } = makeEngine({ script })

  const a = await engine.ingestTurn(turn(1, 'pnpm 装不上，怎么办'))
  const b = await engine.ingestTurn(turn(2, 'pnpm 又报错了'))
  assert.equal(a.consolidating, false)
  assert.equal(b.consolidating, false, 'two similar turns must not reach countThreshold=3')

  const c = await engine.ingestTurn(turn(3, 'pnpm 依赖还是不对'))
  assert.equal(c.consolidating, true)
  await engine.drain()

  const nodes = store.nodesOf('E:/proj')
  assert.equal(nodes.filter(n => n.kind === 'episodic').length, 1)
  assert.equal(nodes.filter(n => n.kind === 'semantic').length, 1)
  assert.equal(store.turnsOf('E:/proj').every(t => t.consolidated), true)
  assert.equal(llm.calls.length, 2, 'one episodic call + one semantic call')
  assert.equal(store.counters.consolidations, 1)
  assert.equal(store.counters.llmTokens, 150)
})

test('P0-1 regression: an empty LLM answer must not lose or half-write memory', async () => {
  const script = [{ text: '{"episodes": []}' }]
  const { store, engine } = makeEngine({ script, config: baseConfig({ consolidation: { ...baseConfig().consolidation, countThreshold: 2 } }) })
  await engine.ingestTurn(turn(1, 'pnpm 问题一'))
  await engine.ingestTurn(turn(2, 'pnpm 问题二'))
  await engine.drain()

  assert.equal(store.nodesOf('E:/proj').length, 0, 'no partial nodes')
  assert.equal(store.turnsOf('E:/proj').length, 2, 'raw turns preserved')
  assert.equal(store.counters.consolidationFailures, 1)
})

test('P0-4 regression: a string pretending to be an array is rejected', async () => {
  const script = [{ text: '{"episodes": "这是一段本该是数组的长文本"}' }]
  const { store, engine } = makeEngine({ script, config: baseConfig({ consolidation: { ...baseConfig().consolidation, countThreshold: 2 } }) })
  await engine.ingestTurn(turn(1, 'pnpm 问题一'))
  await engine.ingestTurn(turn(2, 'pnpm 问题二'))
  await engine.drain()

  assert.equal(store.nodesOf('E:/proj').length, 0)
  assert.equal(store.turnsOf('E:/proj').length, 2)
  assert.equal(store.counters.consolidationFailures, 1)
})

test('LLM failure keeps raw turns and counts the failure', async () => {
  const script = [new Error('provider down')]
  const { store, engine } = makeEngine({ script, config: baseConfig({ consolidation: { ...baseConfig().consolidation, countThreshold: 2 } }) })
  await engine.ingestTurn(turn(1, 'pnpm 问题一'))
  await engine.ingestTurn(turn(2, 'pnpm 问题二'))
  await engine.drain()

  assert.equal(store.turnsOf('E:/proj').length, 2)
  assert.equal(store.counters.consolidationFailures, 1)
})

test('cooldown prevents a second consolidation burst', async () => {
  const config = baseConfig({
    consolidation: { ...baseConfig().consolidation, countThreshold: 2, cooldownMs: 10_000_000 },
  })
  const script = [
    { text: '{"episodes": ["e1"]}' },
    { text: '{"facts": ["f1"]}' },
  ]
  const { engine, store } = makeEngine({ config, script })

  await engine.ingestTurn(turn(1, 'pnpm 一'))
  const second = await engine.ingestTurn(turn(2, 'pnpm 二'))
  await engine.drain()
  assert.equal(second.consolidating, true)

  const third = await engine.ingestTurn(turn(3, 'pnpm 三'))
  const fourth = await engine.ingestTurn(turn(4, 'pnpm 四'))
  await engine.drain()
  assert.equal(third.consolidating, false)
  assert.equal(fourth.consolidating, false, 'cooldown must block the second burst')
  assert.equal(store.counters.consolidations, 1)
})

test('recall returns the consolidated fact and skips the disabled path', async () => {
  const script = [
    { text: '{"episodes": ["依赖安装问题"]}' },
    { text: '{"facts": ["必须手动同步 pnpm 锁文件"]}' },
  ]
  const { engine } = makeEngine({ script, config: baseConfig({ consolidation: { ...baseConfig().consolidation, countThreshold: 2 } }) })
  await engine.ingestTurn(turn(1, 'pnpm 问题一'))
  await engine.ingestTurn(turn(2, 'pnpm 问题二'))
  await engine.drain()

  const items = await engine.recall({ workspace: 'E:/proj', query: 'pnpm 锁文件怎么处理', limit: 5 })
  assert.ok(items.length >= 1)
  assert.ok(items.some(i => i.kind === 'semantic' && i.text.includes('pnpm')))
  assert.ok(items[0].score >= 0.3)
})

test('remember pins a fact once and dedupes repeats', async () => {
  const { store, engine } = makeEngine({ script: [] })
  const first = await engine.remember({ workspace: 'E:/proj', text: '禁止直接 push main', sessionId: 's1' })
  assert.equal(first.ok, true)
  const second = await engine.remember({ workspace: 'E:/proj', text: '禁止直接 push main', sessionId: 's1' })
  assert.equal(second.duplicate, true)
  assert.equal(store.nodesOf('E:/proj').filter(n => n.kind === 'pinned').length, 1)

  const digest = engine.digestSync('E:/proj')
  assert.match(digest, /禁止直接 push main/)
})

test('workspaces are isolated from each other', async () => {
  const { store, engine } = makeEngine({ script: [] })
  await engine.ingestTurn({ ...turn(1, 'pnpm A 项目'), workspace: 'E:/a', sessionId: 'sa' })
  await engine.ingestTurn({ ...turn(1, 'pnpm B 项目'), workspace: 'E:/b', sessionId: 'sb' })
  assert.equal(store.turnsOf('E:/a').length, 1)
  assert.equal(store.turnsOf('E:/b').length, 1)

  await engine.remember({ workspace: 'E:/a', text: 'A 项目用 pnpm workspace' })
  await engine.remember({ workspace: 'E:/b', text: 'B 项目也用 pnpm' })

  const itemsA = await engine.recall({ workspace: 'E:/a', query: 'pnpm', limit: 5 })
  const itemsB = await engine.recall({ workspace: 'E:/b', query: 'pnpm', limit: 5 })
  assert.equal(itemsA.length, 1)
  assert.match(itemsA[0].text, /A 项目/)
  assert.match(itemsB[0].text, /B 项目/)
})

test('merge-first builds a version chain and supersedes the old episode', async () => {
  const config = baseConfig({
    consolidation: { ...baseConfig().consolidation, countThreshold: 2, mergeThreshold: 0.5 },
  })
  const script = [
    { text: '{"episodes": ["pnpm 依赖问题"]}' },
    { text: '{"facts": ["f1"]}' },
    { text: '{"episodes": ["pnpm 依赖问题再次出现"]}' },
    { text: '{"episode": "pnpm 依赖问题合并后的版本"}' },
    { text: '{"facts": ["f2"]}' },
  ]
  const { store, engine } = makeEngine({ config, script })

  await engine.ingestTurn(turn(1, 'pnpm 一'))
  await engine.ingestTurn(turn(2, 'pnpm 二'))
  await engine.drain()
  await engine.ingestTurn(turn(3, 'pnpm 三'))
  await engine.ingestTurn(turn(4, 'pnpm 四'))
  await engine.drain()

  const episodes = store.nodesOf('E:/proj').filter(n => n.kind === 'episodic')
  assert.equal(episodes.length, 2)
  const oldVersion = episodes.find(n => n.supersededBy)
  const latest = episodes.find(n => !n.supersededBy)
  assert.ok(oldVersion && latest)
  assert.equal(oldVersion.supersededBy, latest.id)
  assert.equal(latest.version, 2)
  assert.equal(latest.chainId, oldVersion.id)
  assert.match(latest.text, /合并后/)
  assert.equal(store.counters.mergeAccepted, 1)
})

test('a failed merge keeps the old episode alive and writes the new one', async () => {
  const config = baseConfig({
    consolidation: { ...baseConfig().consolidation, countThreshold: 2, mergeThreshold: 0.5 },
  })
  const script = [
    { text: '{"episodes": ["pnpm 问题"]}' },
    { text: '{"facts": ["f1"]}' },
    { text: '{"episodes": ["pnpm 问题又来了"]}' },
    new Error('merge provider down'),
    { text: '{"facts": ["f2"]}' },
  ]
  const { store, engine } = makeEngine({ config, script })

  await engine.ingestTurn(turn(1, 'pnpm 一'))
  await engine.ingestTurn(turn(2, 'pnpm 二'))
  await engine.drain()
  await engine.ingestTurn(turn(3, 'pnpm 三'))
  await engine.ingestTurn(turn(4, 'pnpm 四'))
  await engine.drain()

  const episodes = store.nodesOf('E:/proj').filter(n => n.kind === 'episodic')
  assert.equal(episodes.length, 2, 'old survives, new is written separately')
  assert.equal(episodes.every(n => n.supersededBy === ''), true, 'nothing was superseded')
  assert.equal(store.counters.mergeFailures, 1)
  assert.equal(store.counters.mergeAccepted, 0)
})

test('version GC deletes only old versions that have a live successor', async () => {
  const { store } = makeEngine({ script: [] })
  const base = {
    workspace: 'E:/proj',
    kind: 'episodic',
    importance: 0.4,
    vec: '',
    dim: 0,
    embedModel: 'fake',
    refs: [],
    source: 'merge',
  }
  await store.putNode({ ...base, id: 'n_old', text: 'v1', ts: 1, supersededBy: 'n_new', chainId: 'n_old', version: 1 })
  await store.putNode({ ...base, id: 'n_new', text: 'v2', ts: 2, supersededBy: '', chainId: 'n_old', version: 2 })
  // 一条没有后继的旧版本（异常数据）不能被清掉
  await store.putNode({ ...base, id: 'n_orphan', text: 'orphan', ts: 1, supersededBy: 'n_missing', chainId: 'n_orphan', version: 1 })

  const removed = await store.gcVersions('E:/proj', { retentionDays: 30, now: 10_000_000_000 })
  assert.equal(removed, 1)
  const ids = store.nodesOf('E:/proj').map(n => n.id).sort()
  assert.deepEqual(ids, ['n_new', 'n_orphan'])
})

test('raw recall is off by default and comes back once enabled per project', async () => {
  const { store, engine } = makeEngine({ script: [] })
  await engine.ingestTurn(turn(1, 'pnpm 锁文件没有同步'))

  let items = await engine.recall({ workspace: 'E:/proj', query: 'pnpm 锁文件', limit: 5 })
  assert.equal(items.length, 0, 'nodes only by default')

  await store.putSettings('E:/proj', { rawRecall: true })
  items = await engine.recall({ workspace: 'E:/proj', query: 'pnpm 锁文件', limit: 5 })
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'turn')
  assert.match(items[0].text, /pnpm/)
})

test('a project-level disable stops ingestion immediately', async () => {
  const { store, engine } = makeEngine({ script: [] })
  await store.putSettings('E:/proj', { enabled: false })
  const result = await engine.ingestTurn(turn(1, 'pnpm 问题'))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'disabled')
  assert.equal(store.turnsOf('E:/proj').length, 0)

  await store.putSettings('E:/proj', { enabled: true })
  const second = await engine.ingestTurn(turn(1, 'pnpm 问题'))
  assert.equal(second.ok, true)
})

test('stats expose counters and embedder identity', async () => {
  const { engine } = makeEngine({ script: [] })
  await engine.ingestTurn(turn(1, 'pnpm 一次'))
  const stats = engine.stats()
  assert.equal(stats.turnsIndexed, 1)
  assert.equal(stats.embedder.id, 'fake')
  assert.equal(stats.size.turns, 1)
})
