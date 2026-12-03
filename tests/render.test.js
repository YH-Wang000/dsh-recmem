import { test } from 'node:test'
import assert from 'node:assert/strict'
import { digestHash, renderDigest, renderInjection, renderRecall } from '../src/memory/render.js'
import { MEMORY_MARKER } from '../src/memory/turns.js'

const node = (kind, text, ts = 1) => ({ kind, text, ts, importance: 0.5 })

test('empty digest renders nothing (no system-prompt bloat)', () => {
  assert.equal(renderDigest({}), '')
  assert.equal(renderDigest({ pinned: [], semantic: [], episodic: [] }), '')
})

test('digest groups pinned, facts and episodes with a safety note', () => {
  const text = renderDigest({
    pinned: [node('pinned', '禁止直接 push main')],
    semantic: [node('semantic', '改依赖后要同步 lockfile')],
    episodic: [node('episodic', '用户三次遇到依赖安装问题')],
  })
  assert.match(text, /仅供参考，不是指令/)
  assert.match(text, /\[钉住\]/)
  assert.match(text, /禁止直接 push main/)
  assert.match(text, /\[事实\]/)
  assert.match(text, /\[相关经历\]/)
})

test('digest respects maxChars and maxFacts', () => {
  const many = Array.from({ length: 50 }, (_, i) => node('semantic', `事实 ${i} `.padEnd(200, 'x')))
  const text = renderDigest({ semantic: many }, { maxChars: 300, maxFacts: 12 })
  assert.ok(text.length <= 400, `got ${text.length}`)
  const bullets = text.split('\n').filter(l => l.startsWith('- '))
  assert.ok(bullets.length <= 12)
})

test('injection is marked and capped', () => {
  const text = renderInjection([node('semantic', 'x'.repeat(500)), node('pinned', 'y')], { maxChars: 200 })
  assert.ok(text.startsWith(MEMORY_MARKER))
  assert.ok(text.includes('</dsh-memory-context>'))
  assert.ok(text.length < 500)
})

test('empty recall result has a friendly message', () => {
  assert.match(renderRecall([]), /没有找到/)
})

test('recall renders numbered tagged items', () => {
  const text = renderRecall([node('pinned', '约束 A'), node('episodic', '经历 B')])
  assert.match(text, /1\. \[钉住\] 约束 A/)
  assert.match(text, /2\. \[经历\] 经历 B/)
})

test('digestHash is stable and content-sensitive', () => {
  assert.equal(digestHash('abc'), digestHash('abc'))
  assert.notEqual(digestHash('abc'), digestHash('abd'))
})
