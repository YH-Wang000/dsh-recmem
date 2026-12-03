/**
 * 自实现的 BERT WordPiece 分词器（零依赖，约 110 行）。
 *
 * 为什么自己写：transformers.js 会连带安装 300 MB 的 onnxruntime-node，
 * 而我们只需要一个分词器。
 *
 * 必须知道的坑（实测踩过）：bge-small-zh-v1.5 的 tokenizer_config 写着
 * do_lower_case=false，但它的词表**不含任何大小写字母**，不小写化会把
 * `Rust` / `TypeScript` / `useEffect` 整词打成 `[UNK]`——实测两个不同句子
 * 会得到完全相同的 token 序列（余弦 1.0），记忆系统会把"用 Rust 写"和
 * "用 Go 写"当成同一句话。因此这里默认强制小写化。
 *
 * 换模型时若词表含大写字母，可传 { lowerCase: false }。
 */
import fs from 'node:fs'

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

function isWhitespace(ch) {
  return /\s/u.test(ch)
}
function isAlnum(ch) {
  return /[\p{L}\p{N}]/u.test(ch)
}
function isPunctuation(ch) {
  const cp = ch.codePointAt(0)
  if ((cp >= 33 && cp <= 47) || (cp >= 58 && cp <= 64) || (cp >= 91 && cp <= 96) || (cp >= 123 && cp <= 126)) return true
  return !isAlnum(ch) && !isWhitespace(ch)
}
function isCjk(cp) {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) ||
    (cp >= 0x2b740 && cp <= 0x2b81f) ||
    (cp >= 0x2b820 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x2f800 && cp <= 0x2fa1f)
  )
}

function splitOnPunc(token) {
  const out = []
  let cur = ''
  for (const ch of token) {
    if (isPunctuation(ch)) {
      if (cur) { out.push(cur); cur = '' }
      out.push(ch)
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out
}

/**
 * 极简 BERT WordPiece 分词器。
 *
 * 注意一个已实测的坑：bge-small-zh-v1.5 的 tokenizer_config 写着
 * do_lower_case=false，但它的词表不含任何大小写字母——不小写化会把
 * Rust / TypeScript / useEffect 这种整词打成 [UNK]（实测两个句子会变成
 * 完全相同的 token 序列，余弦为 1）。因此默认强制小写化。
 */
export class BertTokenizer {
  constructor(vocabPath, options = {}) {
    this.lowerCase = options.lowerCase ?? true
    const lines = fs.readFileSync(vocabPath, 'utf8').split(/\r?\n/)
    this.vocab = new Map()
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i]
      if (t === '' && i === lines.length - 1) continue
      this.vocab.set(t, i)
    }
    this.unk = this.vocab.get('[UNK]')
    this.cls = this.vocab.get('[CLS]')
    this.sep = this.vocab.get('[SEP]')
    this.pad = this.vocab.get('[PAD]')
  }

  basicTokenize(text) {
    let t = this.lowerCase ? String(text).toLowerCase() : String(text)
    t = t.replace(CONTROL, '').replace(/[\s]+/gu, ' ').trim()
    let spaced = ''
    for (const ch of t) {
      if (isCjk(ch.codePointAt(0))) spaced += ` ${ch} `
      else spaced += ch
    }
    const out = []
    for (const w of spaced.split(' ')) {
      if (w === '') continue
      for (const p of splitOnPunc(w)) if (p !== '') out.push(p)
    }
    return out
  }

  wordpiece(token) {
    const chars = [...token]
    if (chars.length > 100) return [this.unk]
    const out = []
    let start = 0
    while (start < chars.length) {
      let end = chars.length
      let found = null
      while (start < end) {
        const sub = (start > 0 ? '##' : '') + chars.slice(start, end).join('')
        if (this.vocab.has(sub)) { found = sub; break }
        end--
      }
      if (found === null) { out.push(this.unk); break }
      out.push(this.vocab.get(found))
      start = end
    }
    return out
  }

  /** 返回不补齐的 token 序列（单条推理按真实长度建张量）。 */
  encode(text, maxLength = 512) {
    const pieces = this.basicTokenize(text)
    let ids = []
    for (const p of pieces) {
      for (const id of this.wordpiece(p)) ids.push(id)
      if (ids.length > maxLength - 2) break
    }
    if (ids.length > maxLength - 2) ids = ids.slice(0, maxLength - 2)
    const inputIds = [this.cls, ...ids, this.sep]
    return {
      inputIds,
      attentionMask: new Array(inputIds.length).fill(1),
      tokenTypeIds: new Array(inputIds.length).fill(0),
    }
  }

  countTokens(text, maxLength = 512) {
    return this.encode(text, maxLength).inputIds.length
  }
}
