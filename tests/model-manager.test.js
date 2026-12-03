import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createModelManager, defaultModelDir, MODEL_FILES } from '../src/model-manager.js'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memory-model-'))
}

test('an empty directory reports every file as missing', () => {
  const manager = createModelManager({ dir: tempDir() })
  const status = manager.status()
  assert.equal(status.installed, false)
  assert.equal(status.missing.length, MODEL_FILES.length)
  assert.equal(status.bytes, 0)
  assert.ok(status.totalBytes > 20_000_000)
})

test('default directory lives under ~/.dsh and is not the repo', () => {
  const dir = defaultModelDir()
  assert.match(dir, /\.dsh[\\/]memory-recmem[\\/]models$/)
  assert.equal(dir.includes('dsh-recmem'), false)
})

test('download writes every file and clears the temp suffix', async () => {
  const dir = tempDir()
  globalThis.fetch = async () => new Response(Buffer.from('x'.repeat(64)), {
    status: 200,
    headers: { 'content-length': '64' },
  })
  const manager = createModelManager({ dir })
  const status = await manager.download()

  assert.equal(status.installed, true)
  assert.equal(status.missing.length, 0)
  assert.equal(status.error, '')
  for (const file of MODEL_FILES) {
    assert.equal(fs.existsSync(path.join(dir, file.name)), true, `${file.name} missing`)
    assert.equal(fs.existsSync(path.join(dir, `${file.name}.part`)), false, `${file.name}.part left behind`)
  }
})

test('a failed response is reported and leaves no partial model', async () => {
  const dir = tempDir()
  globalThis.fetch = async () => new Response('nope', { status: 404 })
  const manager = createModelManager({ dir })
  const status = await manager.download()

  assert.equal(status.installed, false)
  assert.match(status.error, /404/)
  assert.equal(fs.existsSync(path.join(dir, MODEL_FILES[0].name)), false)
  assert.equal(fs.existsSync(path.join(dir, `${MODEL_FILES[0].name}.part`)), false)
})

test('a truncated body is rejected instead of being treated as complete', async () => {
  const dir = tempDir()
  globalThis.fetch = async () => new Response(Buffer.from('short'), {
    status: 200,
    headers: { 'content-length': '999' },
  })
  const manager = createModelManager({ dir })
  const status = await manager.download()

  assert.equal(status.installed, false)
  assert.match(status.error, /incomplete|不完整/)
  assert.equal(fs.existsSync(path.join(dir, MODEL_FILES[0].name)), false)
})

test('already downloaded files are skipped on a second run', async () => {
  const dir = tempDir()
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return new Response(Buffer.from('x'), { status: 200, headers: { 'content-length': '1' } })
  }
  const manager = createModelManager({ dir })
  await manager.download()
  const first = calls
  await manager.download()
  assert.equal(calls, first, 'second download must not refetch existing files')
})
