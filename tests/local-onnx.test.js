import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalOnnxEmbedder } from '../src/embed/local-onnx.js'
import { createEmbedder } from '../src/embed/index.js'
import { cosine } from '../src/vec.js'

/** 模型不再随仓库分发；本地没下载时相关用例跳过（CI 上不会因此失败）。 */
const MODEL_DIR = process.env.MEMORY_MODEL_DIR || path.join(os.homedir(), '.dsh', 'memory-recmem', 'models')
const HAS_MODEL = fs.existsSync(path.join(MODEL_DIR, 'model_int8.onnx'))
const skip = HAS_MODEL ? false : 'embedding model is not downloaded'

let embedder
const get = async () => {
  if (!embedder) {
    embedder = await createLocalOnnxEmbedder({ modelDir: MODEL_DIR, maxTokens: 128 })
    await embedder.warmup()
  }
  return embedder
}

test('bundled onnx runtime + model produce a 512-dim unit vector', { skip }, async () => {
  const e = await get()
  assert.equal(e.dim, 512)
  const [vec] = await e.embed(['pnpm 锁文件没有同步导致 CI 失败'])
  assert.equal(vec.length, 512)
  let norm = 0
  for (const v of vec) norm += v * v
  assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-4, `norm=${Math.sqrt(norm)}`)
})

test('real embeddings separate related from unrelated text', { skip }, async () => {
  const e = await get()
  const [q, related, unrelated] = await e.embed([
    'pnpm 锁文件没有同步，导致 CI 安装依赖失败',
    '依赖锁文件要手动同步，否则流水线会挂',
    '今天天气不错，适合出门散步',
  ])
  const close = cosine(q, related)
  const far = cosine(q, unrelated)
  assert.ok(close > far, `related ${close} should beat unrelated ${far}`)
  assert.ok(close > 0.55, `related similarity too low: ${close}`)
  assert.ok(far < 0.55, `unrelated similarity too high: ${far}`)
})

test('capitalised and lowercase code words are not collapsed to [UNK]', { skip }, async () => {
  const e = await get()
  const [a, b] = await e.embed(['这个项目用 Rust 重写了核心模块', '这个项目用 Go 重写了核心模块'])
  const similarity = cosine(a, b)
  assert.ok(similarity < 0.99, `Rust/Go must not be identical, got ${similarity}`)
  assert.ok(similarity > 0.5, `same sentence with one different keyword should stay close, got ${similarity}`)
})

test('createEmbedder uses the downloaded model when present', { skip }, async () => {
  const { embedder: created, fallbackReason } = await createEmbedder({
    config: { embedding: { provider: 'local-onnx', queryMaxTokens: 64, lexicalDim: 256 } },
    logger: { warn() {} },
    modelDir: MODEL_DIR,
  })
  assert.equal(created.id, 'local-onnx')
  assert.equal(fallbackReason, null)
})

test('createEmbedder degrades to lexical when the model is absent', async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'no-model-'))
  const { embedder: created, fallbackReason } = await createEmbedder({
    config: { embedding: { provider: 'local-onnx', queryMaxTokens: 64, lexicalDim: 64 } },
    logger: { warn() {} },
    modelDir: empty,
  })
  assert.equal(created.id, 'lexical')
  assert.equal(created.dim, 64)
  assert.equal(fallbackReason, 'model-not-downloaded')
})
