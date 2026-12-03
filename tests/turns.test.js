import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  composeTurnText,
  contentToText,
  extractTurns,
  isMemoryMessageText,
  isUserAuthored,
  stripHarnessMetadata,
  turnKey,
} from '../src/memory/turns.js'

const userEvent = (text, time = 1000) => ({
  type: 'user/message',
  time,
  data: { id: 'm1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const assistantEvent = (text, turn, step = 0, time = 1000) => ({
  type: 'assistant/message',
  time,
  data: { turn, step, message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text }] } },
})
const start = (turn, time = 1000) => ({ type: 'turn/start', time, data: { turn } })
const end = (turn, time = 1000) => ({ type: 'turn/end', time, data: { turn, reason: { kind: 'completed' } } })

test('contentToText keeps text blocks and file names only', () => {
  assert.equal(contentToText([{ type: 'text', text: 'a' }, { type: 'image', attachment: {} }]), 'a')
  assert.equal(
    contentToText([{ type: 'file', attachment: { name: 'a.md' } }]),
    '[file: a.md]',
  )
  assert.equal(contentToText(undefined), '')
})

test('extractTurns pairs user and assistant per turn', () => {
  const events = [
    start(1, 100),
    userEvent('问题一', 110),
    assistantEvent('回答一', 1, 0, 120),
    end(1, 130),
    start(2, 200),
    userEvent('问题二', 210),
    assistantEvent('回答二', 2, 0, 220),
    end(2, 230),
  ]
  const turns = extractTurns(events)
  assert.deepEqual(turns.map(t => t.turn), [1, 2])
  assert.equal(turns[0].userText, '问题一')
  assert.equal(turns[0].assistantText, '回答一')
  assert.equal(turns[0].ts, 110)
})

test('extractTurns skips injected memory context', () => {
  const events = [
    start(1, 100),
    { type: 'user/message', time: 105, data: { id: 'm0', role: 'user', content: [{ type: 'text', text: '<dsh-memory-context>\nnotes\n</dsh-memory-context>' }], source: { kind: 'user' } } },
    userEvent('真正的问题', 110),
    assistantEvent('回答', 1, 0, 120),
    end(1, 130),
  ]
  const turns = extractTurns(events)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].userText, '真正的问题')
})

test('extractTurns keeps the unterminated tail', () => {
  const events = [start(1, 100), userEvent('没结束的回合', 110)]
  const turns = extractTurns(events)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].userText, '没结束的回合')
})

test('extractTurns respects maxTurns by keeping the newest', () => {
  const events = []
  for (let i = 1; i <= 5; i++) {
    events.push(start(i, i * 100), userEvent(`q${i}`, i * 100 + 1), end(i, i * 100 + 2))
  }
  assert.deepEqual(extractTurns(events, { maxTurns: 2 }).map(t => t.turn), [4, 5])
})

test('strips the per-turn harness boilerplate before embedding', () => {
  const raw = '帮我看下 CI\n<system-reminder>\nCurrent working directory: E:\\x\nfile policy: danger-full-access\n</system-reminder>'
  const cleaned = stripHarnessMetadata(raw)
  assert.equal(cleaned, '帮我看下 CI')
  assert.ok(!cleaned.includes('danger-full-access'))
})

test('extractTurns drops turns that are pure harness metadata', () => {
  const events = [
    start(1, 100),
    { type: 'user/message', time: 101, data: { id: 'm', role: 'user', content: [{ type: 'text', text: '<system-reminder>only metadata</system-reminder>' }], source: { kind: 'user' } } },
    end(1, 102),
  ]
  assert.equal(extractTurns(events).length, 0)
})

test('strips identical boilerplate from every turn so similarity stays honest', () => {
  const noise = '<system-reminder>cwd E:\\x; skill catalog ...</system-reminder>'
  const events = [
    start(1, 100), userEvent(`pnpm 锁文件${noise}`, 110), end(1, 120),
    start(2, 200), userEvent(`数据库连接池${noise}`, 210), end(2, 220),
  ]
  const turns = extractTurns(events)
  assert.deepEqual(turns.map(t => t.userText), ['pnpm 锁文件', '数据库连接池'])
})

const injected = (kind, text, time = 1000) => ({
  type: 'user/message',
  time,
  data: { id: 'mx', role: 'user', content: [{ type: 'text', text }], source: { kind } },
})

test('only kind=user messages are treated as human input', () => {
  assert.equal(isUserAuthored({ source: { kind: 'user' } }), true)
  assert.equal(isUserAuthored({}), true, 'legacy messages without source stay accepted')
  for (const kind of [
    'runtime-context',
    'skill-catalog',
    'time-context',
    'tool-jobs',
    'repeat-tool-reminder',
    'compact-checkpoint',
    'user-approval',
    'model-selection',
    'agent-message',
    'subagent-settled',
    'goal',
    'schedule',
    'agent-instructions',
    'some-future-kind-nobody-has-invented-yet',
  ]) {
    assert.equal(isUserAuthored({ source: { kind } }), false, `must ignore ${kind}`)
  }
})

test('extractTurns ignores every harness-injected source kind', () => {
  const events = [
    start(1, 100),
    userEvent('真正的问题', 110),
    injected('runtime-context', '<system-reminder>\nCurrent working directory: E:\\x\n</system-reminder>', 111),
    injected('skill-catalog', '<system-reminder>\nA skill is a reusable set...\n</system-reminder>', 112),
    injected('time-context', 'Time sampled while preparing turn 1: 2026-12-03T11:21:32+08:00', 113),
    injected('tool-jobs', 'Background job job-1 finished', 114),
    end(1, 120),
  ]
  const turns = extractTurns(events)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].userText, '真正的问题')
})

test('the allow-list is configurable for future channel kinds', () => {
  const events = [
    start(1, 100),
    userEvent('真正的问题', 110),
    injected('schedule', '[SCHEDULE REMINDER] 每天 9 点提醒我看 CI', 111),
    end(1, 120),
  ]
  assert.equal(extractTurns(events).length, 1)
  const withSchedule = extractTurns(events, { allowedSourceKinds: ['user', 'schedule'] })
  assert.equal(withSchedule.length, 1)
  assert.match(withSchedule[0].userText, /SCHEDULE REMINDER/)
})

test('isMemoryMessageText detects our marker', () => {
  assert.equal(isMemoryMessageText('  <dsh-memory-context>\nx'), true)
  assert.equal(isMemoryMessageText('normal'), false)
})

test('composeTurnText caps length and labels the assistant part', () => {
  const text = composeTurnText('q', 'a', 10)
  assert.ok(text.length <= 10)
  assert.match(composeTurnText('q', 'a'), /\[assistant\]/)
})

test('turnKey is stable', () => {
  assert.equal(turnKey('s1', 3), 's1#3')
})
