import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  effectiveMode,
  foldMode,
  initModeState,
  modeLabel,
  parseModeCommand,
} from '../src/memory/mode.js'

const run = (name, args) => ({
  type: 'command/run',
  seq: 1,
  time: Date.now(),
  data: { commandId: 'c1', name, ...(args === undefined ? {} : { args }), source: { kind: 'user' } },
})

test('default state is auto', () => {
  assert.deepEqual(initModeState(), { mode: 'auto' })
})

test('/memory off and on are folded from command/run', () => {
  let state = initModeState()
  state = foldMode(state, run('memory', 'off'))
  assert.equal(state.mode, 'off')
  state = foldMode(state, run('memory', 'on'))
  assert.equal(state.mode, 'on')
  state = foldMode(state, run('memory', 'auto'))
  assert.equal(state.mode, 'auto')
})

test('unrelated commands and events keep the same state reference', () => {
  const state = initModeState()
  assert.equal(foldMode(state, run('remember', 'x')), state)
  assert.equal(foldMode(state, { type: 'turn/end', data: {} }), state)
  assert.equal(foldMode(state, run('compact')), state)
  assert.equal(state.mode, 'auto')
})

test('fold is pure: never mutates the input state', () => {
  const state = initModeState()
  foldMode(state, run('memory', 'off'))
  assert.equal(state.mode, 'auto')
})

test('invalid arguments leave state untouched', () => {
  const state = initModeState()
  assert.equal(foldMode(state, run('memory', 'onplease')), state)
})

test('effectiveMode resolves auto against the global default', () => {
  assert.equal(effectiveMode('auto', true), 'on')
  assert.equal(effectiveMode('auto', false), 'off')
  assert.equal(effectiveMode('on', false), 'on')
  assert.equal(effectiveMode('off', true), 'off')
})

test('parseModeCommand handles empty, verbs and garbage', () => {
  assert.deepEqual(parseModeCommand(''), { kind: 'status' })
  assert.deepEqual(parseModeCommand('  ON '), { kind: 'set', mode: 'on' })
  assert.deepEqual(parseModeCommand('off'), { kind: 'set', mode: 'off' })
  assert.deepEqual(parseModeCommand('stats'), { kind: 'status' })
  assert.equal(parseModeCommand('nope').kind, 'invalid')
  assert.equal(parseModeCommand('on extra').kind, 'set')
})

test('modeLabel explains auto', () => {
  assert.match(modeLabel('auto', true), /auto/)
  assert.match(modeLabel('off', true), /off/)
})
