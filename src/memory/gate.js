/**
 * 复发门控的纯函数部分（RecMem 的 θ_sim / θ_count）。
 *
 * 说明：这里的阈值必须按 embedding 模型重新标定，不能照抄论文。
 * 论文的 0.7 是为 text-embedding-3-small 定的；本项目用本地 bge-small-zh，
 * 实测同义句对 0.68–0.83、无关句对 0.34，因此默认阈值是 0.62。
 * 详见 docs/PAPER.md。
 */
import { cosine } from '../vec.js'

/** 在候选集里找与 query 相似且过门槛的项，按分数降序。 */
export function selectRelevant(queryVec, items, options = {}) {
  const threshold = options.threshold ?? 0.62
  const limit = options.limit ?? 10
  const scored = []
  for (const item of items) {
    const score = cosine(queryVec, item.vec)
    if (score >= threshold) scored.push({ ...item, score })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit)
}

/** 不设门槛的 top-k（用于召回展示）。 */
export function topK(queryVec, items, limit = 8) {
  const scored = items.map(item => ({ ...item, score: cosine(queryVec, item.vec) }))
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit)
}

/**
 * 复发门控：related 已经过 simThreshold 过滤。
 * 包含新回合本身，凑够 countThreshold 才触发。
 */
export function gateTriggered(relatedCount, countThreshold) {
  return relatedCount + 1 >= countThreshold
}
