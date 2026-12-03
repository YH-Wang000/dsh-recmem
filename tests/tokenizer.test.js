import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { BertTokenizer } from '../src/embed/tokenizer.js'

const vocabPath = fileURLToPath(new URL('./fixtures/vocab.txt', import.meta.url))
const tok = new BertTokenizer(vocabPath)

test('vocab loads with the expected special tokens', () => {
  assert.equal(tok.vocab.size, 21128)
  assert.equal(tok.cls, 101)
  assert.equal(tok.sep, 102)
  assert.equal(tok.unk, 100)
})

test('lowercases latin text before wordpiece (the [UNK] bug)', () => {
  const pieces = tok.encode('Rust').inputIds.map(id => [...tok.vocab].find(([, v]) => v === id)?.[0])
  assert.ok(!pieces.includes('[UNK]'), 'capitalised Rust must not collapse to [UNK]')
  assert.deepEqual(tok.encode('Rust').inputIds, tok.encode('rust').inputIds)
  assert.deepEqual(tok.encode('TypeScript').inputIds, tok.encode('typescript').inputIds)
})

test('splits CJK characters individually and wraps with [CLS]/[SEP]', () => {
  const { inputIds } = tok.encode('打开文件')
  assert.equal(inputIds[0], 101)
  assert.equal(inputIds.at(-1), 102)
  assert.equal(inputIds.length, 4 + 2)
})

test('truncates to maxLength including special tokens', () => {
  const long = '数据库'.repeat(400)
  const { inputIds, attentionMask } = tok.encode(long, 64)
  assert.equal(inputIds.length, 64)
  assert.equal(attentionMask.length, 64)
  assert.equal(inputIds[0], 101)
  assert.equal(inputIds.at(-1), 102)
})

test('keeps word order distinct (Rust vs Go differ)', () => {
  const a = tok.encode('这个项目用 Rust 重写了核心模块').inputIds
  const b = tok.encode('这个项目用 Go 重写了核心模块').inputIds
  assert.notDeepEqual(a, b)
})
