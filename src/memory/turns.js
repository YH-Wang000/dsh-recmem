/**
 * 从会话事件重建"一轮对话"，并决定**什么算真人输入**。
 *
 * 这是最容易出错、也最容易被忽视的模块。两个关键点：
 *
 * 1. 来源过滤（按结构，不按文本）
 *    DSH 会在同一个回合里追加多条 user 角色消息：runtime-context、skill-catalog、
 *    time-context、tool-jobs、compact-checkpoint …… 它们各自带 `source.kind`。
 *    我们只收 `kind === 'user'`。这是 schema 层面的契约（source 是必填字段），
 *    比匹配 `<system-reminder>` 文本稳定得多——后者只是展示层标签，且并非所有
 *    注入消息都带它（time-context、tool-jobs 就没有）。
 *
 * 2. 注入内容不回流
 *    我们自己注入的记忆上下文带 MEMORY_MARKER，摄取时跳过，避免自我污染。
 *
 * `stripHarnessMetadata` 是第二道防线，用于正文里残留的 <system-reminder> 片段。
 */

/** 我们把注入的记忆上下文放在消息开头，摄取时据此跳过它，避免自我污染。 */
export const MEMORY_MARKER = '<dsh-memory-context>'

const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi

/**
 * 去掉 harness 每轮都会追加的样板（cwd、权限策略、技能目录……）。
 * 不过滤的话所有回合会共享同一大段文本，相似度被系统性抬高，
 * 复发门控会对所有话题误触发。
 */
export function stripHarnessMetadata(text) {
  return String(text ?? '')
    .replace(SYSTEM_REMINDER_RE, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function isMemoryMessageText(text) {
  return typeof text === 'string' && text.trimStart().startsWith(MEMORY_MARKER)
}

/**
 * 真人输入的来源标记。
 *
 * DSH 里每条 user 消息都必须带 `source.kind`（`NewUserMessage` 没有默认值），
 * 各类注入消息由各自的产出方打上自己的 kind：runtime-context、skill-catalog、
 * time-context、tool-jobs、repeat-tool-reminder、compact-checkpoint、user-approval、
 * model-selection、agent-message、subagent-settled、goal、schedule、agent-instructions…
 *
 * 这是结构性契约而不是文本约定：<system-reminder> 只是某些产出方的外层包装，
 * 会随版本变化；而"真人是 user、注入是别的 kind"是 schema 层面的约定。
 * 因此按 kind 白名单过滤，新版本新增任何注入类型都会自动被排除。
 */
export const USER_SOURCE_KIND = 'user'
export const DEFAULT_SOURCE_KINDS = [USER_SOURCE_KIND]

export function isUserAuthored(message, allowedKinds = DEFAULT_SOURCE_KINDS) {
  const kind = message?.source?.kind
  // 老日志或缺省 source 的消息按真人输入处理
  return kind === undefined ? true : allowedKinds.includes(kind)
}

/** 从 ContentBlock[] 里抽纯文本；忽略图片、工具块。 */
export function contentToText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block?.type === 'file' && block.attachment?.name) parts.push(`[file: ${block.attachment.name}]`)
  }
  return parts.join('\n').trim()
}

/**
 * 从会话事件里重建"完整回合"：一个 turn 的用户输入 + 助手最终回答。
 * 纯函数，供实时摄取与回填共用。
 *
 * 注意：user/message 事件本身不带 turn，需要靠 turn/start 维护当前回合号。
 */
export function extractTurns(events, options = {}) {
  const maxTurns = options.maxTurns ?? 100
  const allowedKinds = options.allowedSourceKinds ?? DEFAULT_SOURCE_KINDS
  const collected = []
  const pending = new Map() // turn -> { user: [], assistant: [], ts }
  let currentTurn = 0

  function slot(turn, time) {
    let s = pending.get(turn)
    if (!s) {
      s = { user: [], assistant: [], ts: 0 }
      pending.set(turn, s)
    }
    if (!s.ts && time) s.ts = time
    return s
  }

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const time = typeof event.time === 'number' ? event.time : 0

    if (event.type === 'turn/start') {
      currentTurn = event.data?.turn ?? currentTurn
      slot(currentTurn)
      continue
    }

    if (event.type === 'user/message') {
      const msg = event.data ?? {}
      if (!isUserAuthored(msg, allowedKinds)) continue
      const text = stripHarnessMetadata(contentToText(msg.content))
      if (!text || isMemoryMessageText(text)) continue
      const s = slot(currentTurn, time)
      if (!s.ts) s.ts = time
      s.user.push(text)
      continue
    }

    if (event.type === 'assistant/message') {
      const data = event.data ?? {}
      const text = stripHarnessMetadata(contentToText(data.message?.content))
      if (!text) continue
      const turn = typeof data.turn === 'number' ? data.turn : currentTurn
      slot(turn, time).assistant.push(text)
      continue
    }

    if (event.type === 'turn/end') {
      const turn = event.data?.turn ?? currentTurn
      const s = slot(turn, time)
      if (s.user.length > 0) {
        collected.push({
          turn,
          ts: s.ts || time,
          userText: s.user.join('\n').trim(),
          assistantText: s.assistant.join('\n').trim(),
        })
      }
      pending.delete(turn)
    }
  }

  // 没有 turn/end 的尾巴（异常中断）也收下
  for (const [turn, s] of pending) {
    if (s.user.length > 0) {
      collected.push({
        turn,
        ts: s.ts,
        userText: s.user.join('\n').trim(),
        assistantText: s.assistant.join('\n').trim(),
      })
    }
  }

  collected.sort((a, b) => a.turn - b.turn)
  return maxTurns > 0 ? collected.slice(-maxTurns) : collected
}

/** 单条回合组成待嵌入文本：用户意图在前，助手结论在后；超长截断。 */
export function composeTurnText(userText, assistantText, maxChars = 4000) {
  const u = String(userText ?? '').trim()
  const a = String(assistantText ?? '').trim()
  const text = a ? `${u}\n\n[assistant]\n${a}` : u
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text
}

export function turnKey(sessionId, turn) {
  return `${sessionId}#${turn}`
}
