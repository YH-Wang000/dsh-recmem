import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLexicalEmbedder, featuresOf } from '../src/embed/lexical.js'
import { cosine } from '../src/vec.js'

const embedder = createLexicalEmbedder({ dim: 256 })

test('lexical vectors are deterministic and unit length', async () => {
  const [a, b] = await embedder.embed(['pnpm 锁文件没有同步', 'pnpm 锁文件没有同步'])
  assert.deepEqual(Array.from(a), Array.from(b))
  let norm = 0
  for (const v of a) norm += v * v
  assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-5)
})

test('literal overlap scores higher than unrelated text', async () => {
  const [q, related, unrelated] = await embedder.embed([
    'pnpm 锁文件没有同步导致 CI 失败',
    'pnpm 锁文件没有同步，CI 一直失败',
    '今天天气不错适合散步',
  ])
  const close = cosine(q, related)
  const far = cosine(q, unrelated)
  assert.ok(close > far, `expected ${close} > ${far}`)
  assert.ok(close > 0.5, `expected strong literal overlap, got ${close}`)
})

test('features include latin words and CJK bigrams, and drop stopwords', () => {
  const features = featuresOf('the pnpm 锁文件 and 的')
  assert.ok(features.includes('w:pnpm'))
  assert.ok(!features.includes('w:the'))
  assert.ok(!features.includes('w:的'))
  assert.ok(features.some(f => f.startsWith('b:')))
})
