/**
 * 零依赖兜底 embedding：哈希词面向量。
 *
 * 用途只有两个：模型加载失败时保证插件仍可用；测试里做确定性替身。
 * 它抓字面重合（"pnpm 锁文件"≈"pnpm 锁文件没有同步"），抓不到换词说法
 * （"依赖锁文件"≈"lockfile"），所以**不能**替代语义模型做长期记忆。
 */
import { fnv1a } from '../util.js'

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'else', 'for', 'of', 'to', 'in', 'on', 'at', 'by', 'with',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'this', 'that', 'these', 'those', 'it', 'its', 'as', 'from',
  '我', '你', '他', '她', '它', '的', '了', '是', '在', '和', '就', '都', '也', '有', '这', '那', '一个', '我们',
  '你们', '他们', '什么', '怎么', '然后', '可以', '这个', '那个', '还是', '已经', '因为', '所以', '但是', '如果',
])

const LATIN_RE = /[a-z0-9_]+/gi
const CJK_RE = /[\u4e00-\u9fff]/g

/** 抽特征：拉丁词（小写、去停用词、长度≥2）+ 中文二元组。单字噪声太大，不取。 */
export function featuresOf(text) {
  const out = []
  const t = String(text ?? '').toLowerCase()
  for (const m of t.matchAll(LATIN_RE)) {
    const w = m[0]
    if (w.length < 2 || STOPWORDS.has(w)) continue
    out.push(`w:${w}`)
  }
  const cjk = t.match(CJK_RE) ?? []
  for (let i = 0; i + 1 < cjk.length; i++) out.push(`b:${cjk[i]}${cjk[i + 1]}`)
  return out
}

/**
 * 零依赖、确定性的词面向量。没有模型时的兜底：能抓字面重合，抓不到换词说法。
 * 哈希到固定维度，带二次哈希降低碰撞，L2 归一化。
 */
export function createLexicalEmbedder({ dim = 256 } = {}) {  const project = (features) => {
    const vec = new Float32Array(dim)
    for (const f of features) {
      const h = fnv1a(f)
      vec[h % dim] += 1
      vec[(h >>> 8) % dim] += 0.5
    }
    let norm = 0
    for (let i = 0; i < dim; i++) norm += vec[i] * vec[i]
    norm = Math.sqrt(norm)
    if (norm > 0) for (let i = 0; i < dim; i++) vec[i] /= norm
    return vec
  }

  return {
    id: 'lexical',
    modelId: `lexical-v1-${dim}`,
    dim,
    async warmup() {},
    async embed(texts) {
      return texts.map(t => project(featuresOf(t)))
    },
  }
}
