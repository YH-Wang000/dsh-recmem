import { test } from 'node:test'
import assert from 'node:assert/strict'
import { gateTriggered, selectRelevant, topK } from '../src/memory/gate.js'

const vec = values => Float32Array.from(values)

test('selectRelevant filters by threshold and sorts by score', () => {
  const items = [
    { key: 'a', vec: vec([1, 0]) },
    { key: 'b', vec: vec([0.8, 0.6]) },
    { key: 'c', vec: vec([0, 1]) },
  ]
  const hits = selectRelevant(vec([1, 0]), items, { threshold: 0.7, limit: 10 })
  assert.deepEqual(hits.map(h => h.key), ['a', 'b'])
  assert.ok(hits[0].score > hits[1].score)
})

test('selectRelevant honours limit', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ key: `k${i}`, vec: vec([1, 0]) }))
  assert.equal(selectRelevant(vec([1, 0]), items, { threshold: 0.5, limit: 3 }).length, 3)
})

test('gate boundary is inclusive: related+1 >= countThreshold', () => {
  assert.equal(gateTriggered(1, 3), false)
  assert.equal(gateTriggered(2, 3), true)
  assert.equal(gateTriggered(4, 5), true)
})

test('topK returns the closest items even below threshold', () => {
  const items = [{ key: 'a', vec: vec([1, 0]) }, { key: 'b', vec: vec([0, 1]) }]
  const top = topK(vec([1, 0]), items, 1)
  assert.equal(top[0].key, 'a')
  assert.ok(top[0].score > 0.99)
})
