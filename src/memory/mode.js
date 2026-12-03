/**
 * 单个会话的记忆开关。
 *
 * 为什么是纯函数：开关状态不落配置、不落插件存储，而是从会话日志里的
 * `command/run` 事件折叠出来。这样重放、fork 子会话、卸载重装都不会漂，
 * 因为它本来就是日志的一部分。DSH 的 sessionProjections 会按事件顺序
 * 重放这段折叠逻辑。
 */
import { z } from 'zod'

export const MODE_PROJECTION_KEY = 'memory-recmem-mode'
export const MODE_STATE_VERSION = 1

export const modeStateSchema = z.object({
  mode: z.enum(['auto', 'on', 'off']),
})

export function initModeState() {
  return { mode: 'auto' }
}

/**
 * 单会话开关的唯一事实源：会话日志里的 `command/run`。
 * 纯函数、可重放、可 fork 继承；不读配置、不读存储。
 */
export function foldMode(state, event) {
  if (event?.type !== 'command/run') return state
  const data = event.data ?? {}
  if (data.name !== 'memory') return state
  const parsed = parseModeCommand(data.args ?? '')
  if (parsed.kind !== 'set') return state
  if (parsed.mode === state.mode) return state
  return { ...state, mode: parsed.mode }
}

/** @returns {{kind:'set', mode:'on'|'off'|'auto'} | {kind:'status'} | {kind:'invalid', raw:string}} */
export function parseModeCommand(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return { kind: 'status' }
  const word = text.split(/\s+/)[0].toLowerCase()
  if (word === 'on' || word === 'off' || word === 'auto') return { kind: 'set', mode: word }
  if (word === 'status' || word === 'stats') return { kind: 'status' }
  return { kind: 'invalid', raw: text }
}

/** 会话实际是否生效：显式开关优先，否则跟随全局默认。 */
export function effectiveMode(mode, defaultEnabled) {
  if (mode === 'on') return 'on'
  if (mode === 'off') return 'off'
  return defaultEnabled ? 'on' : 'off'
}

export function modeLabel(mode, defaultEnabled) {
  const effective = effectiveMode(mode, defaultEnabled)
  if (mode === 'auto') return `auto（全局默认 ${defaultEnabled ? '开' : '关'} → 当前${effective === 'on' ? '开' : '关'}）`
  return `${mode}（当前${effective === 'on' ? '开' : '关'}）`
}
