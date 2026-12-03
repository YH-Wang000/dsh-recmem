/**
 * 向量编解码与余弦相似度。
 *
 * 向量存进 JSON 记录时用 base64 包装 Float32Array：512 维约 2.7 KB，
 * 换成 JSON 数字数组要 30 KB 左右。编码/解码都不做归一化，
 * 归一化在 embedding provider 里完成（保证同一条文本只算一次）。
 */
export function encodeVec(vec) {
  const buf = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
  return buf.toString('base64')
}

export function decodeVec(b64, dim) {
  const buf = Buffer.from(b64, 'base64')
  const vec = new Float32Array(dim)
  const n = Math.min(dim, Math.floor(buf.length / 4))
  for (let i = 0; i < n; i++) vec[i] = buf.readFloatLE(i * 4)
  return vec
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}
