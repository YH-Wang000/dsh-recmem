/**
 * 模型管理器：把 embedding 模型从"随包自带"改成"按需下载"。
 *
 * 为什么：模型 24 MB，塞进仓库会让 clone 变重、也违背"代码仓库只放代码"的直觉。
 * 推理引擎（ONNX Runtime wasm）仍然随包，因为它是运行时不是模型。
 *
 * 设计：
 * - 文件清单固定，缺哪个下哪个；已存在的跳过（可断点续传的粒度是"文件"）
 * - 先写 `.part` 再 rename，下载中断不会留下半个模型被误认为可用
 * - 进度以字节计，供设置页轮询
 * - 源可配置：默认 hf-mirror（国内可达），可切 huggingface.co
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

/** 模型文件清单。size 只用于展示与进度估算，实际以下载结果为准。 */
export const MODEL_FILES = [
  { name: 'model_int8.onnx', path: 'onnx/model_int8.onnx', size: 23_903_394 },
  { name: 'tokenizer.json', path: 'tokenizer.json', size: 439_125 },
  { name: 'vocab.txt', path: 'vocab.txt', size: 109_540 },
  { name: 'config.json', path: 'config.json', size: 716 },
]

export const DEFAULT_MODEL_BASE = 'https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/'

export function defaultModelDir() {
  return path.join(os.homedir(), '.dsh', 'memory-recmem', 'models')
}

export function createModelManager(options = {}) {
  const dir = options.dir || defaultModelDir()
  const baseUrl = ensureSlash(options.baseUrl || DEFAULT_MODEL_BASE)
  const logger = options.logger
  const state = { downloading: false, downloaded: 0, total: 0, current: '', error: '' }

  function filePath(file) {
    return path.join(dir, file.name)
  }

  function status() {
    const present = []
    const missing = []
    let bytes = 0
    for (const file of MODEL_FILES) {
      let size = 0
      try {
        size = fs.statSync(filePath(file)).size
      } catch {
        size = 0
      }
      if (size > 0) {
        present.push({ name: file.name, bytes: size })
        bytes += size
      } else {
        missing.push(file.name)
      }
    }
    return {
      dir,
      baseUrl,
      installed: missing.length === 0,
      present,
      missing,
      bytes,
      totalBytes: MODEL_FILES.reduce((sum, file) => sum + file.size, 0),
      downloading: state.downloading,
      progress: { downloaded: state.downloaded, total: state.total, current: state.current },
      error: state.error,
    }
  }

  async function downloadFile(file) {
    const target = filePath(file)
    await fsp.mkdir(dir, { recursive: true })
    const url = baseUrl + file.path
    const response = await fetch(url, { redirect: 'follow' })
    if (!response.ok) throw new Error(`下载 ${file.name} 失败：HTTP ${response.status}`)
    const total = Number(response.headers.get('content-length')) || 0
    state.current = file.name
    state.total = total || file.size

    const temp = `${target}.part`
    const handle = await fsp.open(temp, 'w')
    try {
      for await (const chunk of response.body) {
        await handle.write(chunk)
        state.downloaded += chunk.length
      }
    } finally {
      await handle.close()
    }
    const written = (await fsp.stat(temp)).size
    if (total > 0 && written !== total) {
      await fsp.rm(temp, { force: true })
      throw new Error(`下载 ${file.name} 不完整：${written}/${total}`)
    }
    await fsp.rename(temp, target)
    return written
  }

  /** 启动一次下载。重复调用在下载中时直接返回当前状态。 */
  async function download() {
    if (state.downloading) return status()
    state.downloading = true
    state.error = ''
    state.downloaded = 0
    state.total = MODEL_FILES.reduce((sum, file) => sum + file.size, 0)
    try {
      for (const file of MODEL_FILES) {
        let exists = 0
        try {
          exists = fs.statSync(filePath(file)).size
        } catch {
          exists = 0
        }
        if (exists > 0) {
          state.downloaded += exists
          continue
        }
        await downloadFile(file)
      }
    } catch (error) {
      state.error = String((error && error.message) || error)
      logger?.warn?.(`memory model download failed: ${state.error}`)
    } finally {
      state.downloading = false
      state.current = ''
    }
    return status()
  }

  return { dir, status, download, files: MODEL_FILES }
}

function ensureSlash(url) {
  return url.endsWith('/') ? url : `${url}/`
}
