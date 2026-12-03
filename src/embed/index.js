/**
 * embedding 的唯一入口，也是"以后能加来源"的扩展点。
 *
 * 调用方（门控、检索、巩固）只依赖返回对象：
 *   { id, modelId, dim, warmup(), embed(texts, { maxTokens }), countTokens? }
 *
 * 新增 provider（Ollama / OpenAI 兼容端点）时，只需要在下面加一个分支，
 * 业务代码一行都不用改。降级策略：本地模型加载失败 → lexical，
 * 保证"装完就能用"，不会因为缺模型让整个插件不可用。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createLexicalEmbedder } from './lexical.js'
import { createLocalOnnxEmbedder } from './local-onnx.js'

/**
 * 唯一的 embedding 入口。调用方（门控/检索/巩固）只认这个返回对象：
 *   { id, modelId, dim, warmup(), embed(texts, {maxTokens}) }
 * 以后加 Ollama / OpenAI 兼容端点，只需要在 provider 里多一个分支，
 * 业务代码不需要改动。
 */
export async function createEmbedder({ config, logger, modelDir }) {
  const requested = String(config.embedding?.provider ?? 'local-onnx')
  const fallback = reason =>
    ({ embedder: createLexicalEmbedder({ dim: Number(config.embedding?.lexicalDim ?? 256) }), fallbackReason: reason })

  if (requested === 'lexical') return fallback('configured')
  if (requested !== 'local-onnx') {
    logger?.warn?.(`unknown embedding provider "${requested}", falling back to local-onnx`)
  }

  // 模型不再随包，没下载就退回词面向量，保证插件始终可用
  try {
    await fs.access(path.join(modelDir, 'model_int8.onnx'))
  } catch {
    return fallback('model-not-downloaded')
  }

  try {
    const embedder = await createLocalOnnxEmbedder({
      modelDir,
      maxTokens: Number(config.embedding?.queryMaxTokens ?? 128),
    })
    await embedder.warmup()
    return { embedder, fallbackReason: null }
  } catch (error) {
    logger?.warn?.(`local-onnx embedding unavailable, falling back to lexical: ${error?.message ?? error}`)
    return fallback(String(error?.message ?? error))
  }
}
