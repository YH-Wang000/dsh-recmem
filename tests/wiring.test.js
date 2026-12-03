import { test } from 'node:test'
import assert from 'node:assert/strict'
import { wire } from '../src/plugin.js'
import { baseConfig, createFakeDomain } from './helpers/fake.js'

const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))

/** 测试里 defineDomain 只是恒等函数：我们只关心 spec 被正确构造与传递。 */
const defineDomain = spec => Object.freeze(spec)

function createFakeCtx() {
  const listeners = new Map()
  const commands = new Map()
  const tools = new Map()
  const sections = new Map()
  const domain = createFakeDomain()
  const agents = new Map()

  const on = (name, fn) => {
    if (!listeners.has(name)) listeners.set(name, [])
    listeners.get(name).push(fn)
    return () => {}
  }
  const emit = async (name, ...args) => {
    for (const fn of listeners.get(name) ?? []) await fn(...args)
  }

  const ctx = {
    logger: { info() {}, warn() {} },
    on,
    effect: fn => {
      fn()
      return () => {}
    },
    get: name => (name === 'llm' ? null : undefined),
    commands: {
      register: def => {
        commands.set(def.name, def)
        return () => commands.delete(def.name)
      },
    },
    tools: {
      register: def => {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    storageDomain: { open: async () => domain },
    webServer: { register: () => () => {} },
    workingDirectory: { get: session => session?.header?.cwd ?? 'unknown' },
    agents: { get: id => agents.get(id) },
    sessionProjections: {
      register: async definition => {
        const states = new Map()
        return {
          stateOf: session => states.get(String(session?.id)) ?? definition.init(),
          dispose: async () => {},
        }
      },
    },
  }

  function makeAgent(session) {
    const agent = {
      id: session.id,
      session,
      model: { current: () => ({ provider: 'fake', model: 'fake' }) },
      ctx: {
        systemPrompt: {
          section: def => {
            sections.set(def.name, def)
            return () => sections.delete(def.name)
          },
        },
        on,
      },
    }
    agents.set(String(session.id), agent)
    return agent
  }

  return { ctx, domain, commands, tools, sections, listeners, emit, makeAgent }
}

function makeSession(id = 's1', cwd = 'E:/proj') {
  return {
    id,
    header: { cwd },
    seq: 0,
    snapshotEvents: () => [],
    ownEvents: () => [],
  }
}

const lexicalConfig = () =>
  baseConfig({
    embedding: { provider: 'lexical', queryMaxTokens: 128, ingestMaxTokens: 256, lexicalDim: 128 },
  })

test('wire registers commands, tool and per-agent section', async () => {
  const fake = createFakeCtx()
  wire(fake.ctx, lexicalConfig(), { defineDomain })
  await tick()

  assert.ok(fake.commands.has('memory'))
  assert.ok(fake.commands.has('remember'))
  assert.ok(fake.tools.has('memory_recall'))

  const session = makeSession()
  const agent = fake.makeAgent(session)
  await fake.emit('agent/created', { agent })

  const section = fake.sections.get('memory:recmem-digest')
  assert.ok(section, 'digest section must be registered on the agent context')
  assert.equal(typeof section.text, 'function')
  assert.equal(section.text(), '')
})

test('a completed turn is ingested into the store', async () => {
  const fake = createFakeCtx()
  wire(fake.ctx, lexicalConfig(), { defineDomain })
  await tick()
  const session = makeSession()
  const agent = fake.makeAgent(session)
  await fake.emit('agent/created', { agent })

  await fake.emit('session/event', session, { type: 'turn/start', time: 10, data: { turn: 1 } })
  await fake.emit('session/event', session, {
    type: 'user/message',
    time: 11,
    data: {
      id: 'm1',
      role: 'user',
      content: [{ type: 'text', text: 'pnpm 锁文件没有同步' }],
      source: { kind: 'user' },
    },
  })
  await fake.emit('session/event', session, {
    type: 'assistant/message',
    time: 12,
    data: {
      turn: 1,
      step: 0,
      message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '需要手动同步 lockfile' }] },
    },
  })
  await fake.emit('session/event', session, {
    type: 'turn/end',
    time: 13,
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  await tick(150)

  const turns = [...fake.domain.table('turns').entries()]
  assert.equal(turns.length, 1)
  const [domainKey, record] = turns[0]
  assert.match(String(domainKey), /^[a-zA-Z0-9_-]+$/)
  assert.equal(record.key, 's1#1', 'logical key stays in the record')
  assert.equal(record.workspace, 'E:/proj')
  assert.match(record.text, /pnpm/)
  assert.equal(record.consolidated, false)
})

test('/memory returns status and /remember pins a fact', async () => {
  const fake = createFakeCtx()
  wire(fake.ctx, lexicalConfig(), { defineDomain })
  await tick()
  const session = makeSession()
  const agent = fake.makeAgent(session)
  await fake.emit('agent/created', { agent })

  const memory = fake.commands.get('memory')
  const status = await memory.handler({ agent, rawInput: '', attachments: [], signal: new AbortController().signal })
  assert.equal(status.kind, 'success')
  assert.match(status.text, /记忆状态/)

  const remember = fake.commands.get('remember')
  const pinned = await remember.handler({
    agent,
    rawInput: '禁止直接 push main',
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(pinned.kind, 'success')
  assert.match(pinned.text, /已钉住/)

  const nodes = [...fake.domain.table('nodes').entries()]
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0][1].kind, 'pinned')

  const section = fake.sections.get('memory:recmem-digest')
  assert.match(section.text(), /禁止直接 push main/)
})

test('memory_recall tool answers from the pinned memory', async () => {
  const fake = createFakeCtx()
  wire(fake.ctx, lexicalConfig(), { defineDomain })
  await tick()
  const session = makeSession()
  const agent = fake.makeAgent(session)
  await fake.emit('agent/created', { agent })

  await fake.commands
    .get('remember')
    .handler({ agent, rawInput: 'pnpm 锁文件必须手动同步', attachments: [], signal: new AbortController().signal })

  const tool = fake.tools.get('memory_recall')
  const value = await tool.execute({ query: 'pnpm 锁文件', limit: 5 }, { agent })
  assert.equal(value.count, 1)
  assert.match(value.text, /pnpm 锁文件必须手动同步/)
})

test('an empty user turn is not stored', async () => {
  const fake = createFakeCtx()
  wire(fake.ctx, lexicalConfig(), { defineDomain })
  await tick()
  const session = makeSession()
  const agent = fake.makeAgent(session)
  await fake.emit('agent/created', { agent })

  await fake.emit('session/event', session, { type: 'turn/start', time: 10, data: { turn: 1 } })
  await fake.emit('session/event', session, {
    type: 'turn/end',
    time: 11,
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  await tick(100)
  assert.equal([...fake.domain.table('turns').entries()].length, 0)
})

test('domain record keys satisfy the per-record layout charset', async () => {
  const fake = createFakeCtx()
  wire(fake.ctx, lexicalConfig(), { defineDomain })
  await tick()
  const session = makeSession('session-with:odd/chars', 'E:/proj')
  const agent = fake.makeAgent(session)
  await fake.emit('agent/created', { agent })

  await fake.emit('session/event', session, { type: 'turn/start', time: 10, data: { turn: 7 } })
  await fake.emit('session/event', session, {
    type: 'user/message',
    time: 11,
    data: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'pnpm 锁文件' }], source: { kind: 'user' } },
  })
  await fake.emit('session/event', session, {
    type: 'turn/end',
    time: 12,
    data: { turn: 7, reason: { kind: 'completed' } },
  })
  await tick(150)

  const keys = [...fake.domain.table('turns').keys()]
  assert.equal(keys.length, 1)
  for (const key of keys) {
    assert.match(String(key), /^[a-zA-Z0-9_-]+$/, `unsafe domain key: ${key}`)
  }
})

test('live ingestion keeps only human input, not harness-injected user messages', async () => {
  const fake = createFakeCtx()
  wire(fake.ctx, lexicalConfig(), { defineDomain })
  await tick()
  const session = makeSession('s-inject', 'E:/proj')
  const agent = fake.makeAgent(session)
  await fake.emit('agent/created', { agent })

  const userMsg = (source, text, time) => ({
    type: 'user/message',
    time,
    data: { id: `m-${time}`, role: 'user', content: [{ type: 'text', text }], source },
  })

  await fake.emit('session/event', session, { type: 'turn/start', time: 10, data: { turn: 1 } })
  await fake.emit('session/event', session, userMsg({ kind: 'user' }, 'pnpm 锁文件没有同步', 11))
  await fake.emit(
    'session/event',
    session,
    userMsg({ kind: 'runtime-context' }, '<system-reminder>\nCurrent working directory: E:/proj\n</system-reminder>', 12),
  )
  await fake.emit(
    'session/event',
    session,
    userMsg({ kind: 'skill-catalog' }, '<system-reminder>\nA skill is a reusable set of instructions\n</system-reminder>', 13),
  )
  await fake.emit(
    'session/event',
    session,
    userMsg({ kind: 'time-context' }, 'Time sampled while preparing turn 1, step 1: 2026-12-03T11:21:32+08:00', 14),
  )
  await fake.emit('session/event', session, userMsg({ kind: 'tool-jobs' }, 'Background job job-1 finished', 15))
  await fake.emit('session/event', session, {
    type: 'turn/end',
    time: 16,
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  await tick(150)

  const records = [...fake.domain.table('turns').entries()].map(([, value]) => value)
  assert.equal(records.length, 1)
  assert.equal(records[0].text, 'pnpm 锁文件没有同步')
  assert.ok(!records[0].text.includes('system-reminder'))
  assert.ok(!records[0].text.includes('Time sampled'))
  assert.ok(!records[0].text.includes('Background job'))
})

test('enabled=false registers nothing at all', async () => {
  const fake = createFakeCtx()
  wire(fake.ctx, baseConfig({ enabled: false }), { defineDomain })
  await tick()
  assert.equal(fake.commands.size, 0)
  assert.equal(fake.tools.size, 0)
  assert.equal(fake.listeners.size, 0)
})
