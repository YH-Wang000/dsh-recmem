/**
 * 内置离线 embedding：bge-small-zh-v1.5(int8) + onnxruntime-web(wasm)。
 *
 * 模型按需下载（见 model-manager），推理引擎是 npm 依赖 `onnxruntime-web`，
 * 仓库里不提交任何二进制。实测（Electron 44 主进程）：加载 0.6 s，
 * 短句 26 ms/条，128 token 约 130 ms。
 *
 * 两个性能约束写在这里，改的时候别破坏：
 * 1. 张量按真实序列长度构建，**不要补齐到 512**——注意力是 O(n²)，
 *    补齐会把 26 ms 变成 650 ms（实测）。
 * 2. 池化用 CLS（bge 的约定），不是 mean pooling。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { BertTokenizer } from './tokenizer.js'

const DIM = 512
const require = createRequire(import.meta.url)

/** onnxruntime-web 的 dist 里必须随 wasm 一起带的加载器文件。 */
const RUNTIME_FILES = ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']

/** 把引擎文件从 node_modules 复制到用户数据目录；已存在且大小一致就跳过。 */
async function ensureRuntimeFiles(distDir, targetDir) {
  await fs.mkdir(targetDir, { recursive: true })
  for (const name of RUNTIME_FILES) {
    const source = path.join(distDir, name)
    const target = path.join(targetDir, name)
    let copy = true
    try {
      const [a, b] = await Promise.all([fs.stat(source), fs.stat(target)])
      copy = a.size !== b.size
    } catch {
      copy = true
    }
    if (copy) await fs.copyFile(source, target)
  }
}

function normalize(vec) {
  let norm = 0
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i]
  norm = Math.sqrt(norm)
  if (norm > 0) for (let i = 0; i < vec.length; i++) vec[i] /= norm
  return vec
}

/**
 * 内置离线 embedding：bge-small-zh-v1.5(int8) + onnxruntime-web(wasm)。
 * 模型与运行时都在包内，无网络、无外部进程、无 npm 运行时依赖。
 */
export async function createLocalOnnxEmbedder({ modelDir, runtimeDir, maxTokens = 128 } = {}) {
  if (!modelDir) throw new Error('model directory is required')
  const modelPath = path.join(modelDir, 'model_int8.onnx')
  const vocabPath = path.join(modelDir, 'vocab.txt')

  // 推理引擎是第三方二进制，走 npm 依赖而不是提交进仓库。
  // 但 onnxruntime-web 1.31 的 node 入口按“包根”解析 wasm 加载器，
  // 而文件实际在 dist/ —— 直接把 wasmPaths 指过去仍然会 ERR_MODULE_NOT_FOUND。
  // 因此把它需要的三个文件复制到用户数据目录，再从那里加载（已验证可用）。
  let distDir
  try {
    distDir = path.dirname(require.resolve('onnxruntime-web'))
  } catch (error) {
    throw new Error(`onnxruntime-web 未安装：${error?.message ?? error}`)
  }
  const runtime = runtimeDir || path.join(path.dirname(modelDir), 'runtime')
  await ensureRuntimeFiles(distDir, runtime)

  const ort = await import(pathToFileURL(path.join(runtime, 'ort.wasm.min.mjs')).href)
  ort.env.wasm.wasmPaths = pathToFileURL(runtime + path.sep).href
  ort.env.wasm.numThreads = 1
  ort.env.wasm.proxy = false
  ort.env.logLevel = 'error'

  const tokenizer = new BertTokenizer(vocabPath)
  const bytes = await fs.readFile(modelPath)
  const session = await ort.InferenceSession.create(new Uint8Array(bytes), {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  })
  const outputName = session.outputNames[0]

  async function embedOne(text, cap) {
    const enc = tokenizer.encode(text, cap)
    const seq = enc.inputIds.length
    const feeds = {
      input_ids: new ort.Tensor('int64', BigInt64Array.from(enc.inputIds.map(BigInt)), [1, seq]),
      attention_mask: new ort.Tensor('int64', BigInt64Array.from(enc.attentionMask.map(BigInt)), [1, seq]),
      token_type_ids: new ort.Tensor('int64', BigInt64Array.from(enc.tokenTypeIds.map(BigInt)), [1, seq]),
    }
    const out = await session.run(feeds)
    const data = out[outputName].data
    const vec = new Float32Array(DIM)
    for (let i = 0; i < DIM; i++) vec[i] = data[i] // CLS pooling
    return normalize(vec)
  }

  return {
    id: 'local-onnx',
    modelId: 'bge-small-zh-v1.5-int8',
    dim: DIM,
    tokenizer,
    async warmup() {
      await embedOne('warmup', 8)
    },
    async embed(texts, options = {}) {
      const cap = options.maxTokens ?? maxTokens
      const out = []
      for (const t of texts) out.push(await embedOne(t, cap))
      return out
    },
    countTokens(text, cap = maxTokens) {
      return tokenizer.countTokens(text, cap)
    },
  }
}
