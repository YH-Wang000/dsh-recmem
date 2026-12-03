/**
 * 通用小工具：哈希、安全键、文本裁剪、JSON 抠取。
 *
 * 这里的函数都不依赖 DSH，也不持有状态，便于单测。
 * `safeKey` 不是装饰性的：DSH 的 per-record domain 只接受
 * `[a-zA-Z0-9_-]+` 作为记录键，而我们的逻辑键是 `sessionId#turn`，
 * 直接落盘会在第一次写入时失败。
 */
import { createHash } from 'node:crypto'

/** 32-bit FNV-1a, stable across runs and platforms. */
export function fnv1a(str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

export function sha1Hex(str, length = 40) {
  return createHash('sha1').update(str).digest('hex').slice(0, length)
}

/**
 * 存储后端 per-record 布局要求 key 匹配 `[a-zA-Z0-9_-]+`。
 * 把任意 id 变成安全 key，并带一段哈希避免清洗后碰撞。
 */
export function safeKey(raw) {
  const s = String(raw)
  const cleaned = s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96)
  return `${cleaned}_${sha1Hex(s, 6)}`
}

export function clampText(text, maxChars) {
  if (typeof text !== 'string') return ''
  const t = text.trim()
  if (t.length <= maxChars) return t
  return `${t.slice(0, Math.max(0, maxChars - 1))}…`
}

export function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== ''
}

/**
 * 从模型输出里抠出 JSON 对象。容忍 ```json 围栏、前后解释性文字。
 * 解析失败返回 undefined，绝不抛。
 */
export function extractJsonObject(text) {
  if (typeof text !== 'string') return undefined
  let t = text.trim()
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) t = fence[1].trim()
  const start = t.indexOf('{')
  const end = t.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return undefined
  try {
    return JSON.parse(t.slice(start, end + 1))
  } catch {
    return undefined
  }
}

/**
 * HTTP 路由的同源校验。
 *
 * 插件注册的 /api 路由默认没有 DSH 的访问检查——浏览器里任意网页都能 fetch 它。
 * 市场会给这类插件打安全标签（"HTTP 路由未做访问检查"），所以这里按
 * `sec-fetch-site` 与 `Origin` 做最小校验：只接受同源请求。
 *
 * 兼容 Fetch 风格 Headers 与 Node 风格普通对象。
 */
export function isSameOriginRequest(headers) {
  const get = name => {
    if (!headers) return undefined
    if (typeof headers.get === 'function') return headers.get(name)
    return headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()]
  }

  const site = String(get('sec-fetch-site') ?? '').toLowerCase()
  if (site === 'cross-site') return false

  const origin = get('origin')
  if (!origin) return true
  const host = get('host')
  if (!host) return false
  try {
    return new URL(String(origin)).host === String(host)
  } catch {
    return false
  }
}

export function nowMs() {
  return Date.now()
}
