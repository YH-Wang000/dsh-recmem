import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseEpisodes, parseFacts } from '../src/memory/prompts.js'

test('parses a normal episodes payload', () => {
  const result = parseEpisodes('{"episodes": ["第一段", "第二段"]}')
  assert.equal(result.ok, true)
  assert.deepEqual(result.items, ['第一段', '第二段'])
})

test('tolerates markdown fences and surrounding prose', () => {
  const text = 'Here you go:\n```json\n{"facts": ["a"]}\n```\nthanks'
  const result = parseFacts(text)
  assert.equal(result.ok, true)
  assert.deepEqual(result.items, ['a'])
})

test('rejects a string masquerading as an array (P0-4)', () => {
  const result = parseEpisodes('{"episodes": "这是一段长文本"}')
  assert.equal(result.ok, false)
  assert.match(result.reason, /not-array/)
  assert.equal(result.items, undefined)
})

test('rejects an object masquerading as an array', () => {
  assert.equal(parseFacts('{"facts": {"a": 1}}').ok, false)
})

test('recovers an object wrapped in a top-level array instead of crashing', () => {
  const result = parseEpisodes('[{"episodes": ["x"]}]')
  assert.equal(result.ok, true)
  assert.deepEqual(result.items, ['x'])
})

test('rejects broken JSON without throwing', () => {
  assert.equal(parseEpisodes('{"episodes": [').ok, false)
  assert.equal(parseEpisodes('').ok, false)
  assert.equal(parseEpisodes(undefined).ok, false)
})

test('rejects non-string items instead of iterating them', () => {
  assert.equal(parseEpisodes('{"episodes": ["ok", 42]}').ok, false)
  assert.equal(parseFacts('{"facts": [null]}').ok, false)
})

test('caps item count and dedupes case-insensitively', () => {
  const result = parseEpisodes('{"episodes": ["A", "a", "B", "C", "D"]}', { maxEpisodes: 3 })
  assert.equal(result.ok, true)
  assert.deepEqual(result.items, ['A', 'B', 'C'])
})

test('empty arrays are valid and mean "nothing to write"', () => {
  const result = parseEpisodes('{"episodes": []}')
  assert.equal(result.ok, true)
  assert.deepEqual(result.items, [])
})
