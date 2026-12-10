/** Candidate areas shown when a path is not covered: cheap, path-based similarity. */

import path from 'node:path'
import type { DomainRecord } from './types.js'

export interface Nearby {
  domain: DomainRecord
  score: number
  reason: string
}

const NOISE = new Set(['md', 'txt', 'json', 'yaml', 'yml', 'html', 'pdf', 'png', 'jpg', 'jpeg', 'csv'])

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(token => token.length >= 3 && !NOISE.has(token))
}

function commonSegments(a: string, b: string): { count: number; prefix: string } {
  const left = a.split(path.sep).filter(Boolean)
  const right = b.split(path.sep).filter(Boolean)
  let count = 0
  while (count < left.length && count < right.length && left[count] === right[count]) count += 1
  return { count, prefix: left.slice(0, count).join(path.sep) }
}

/**
 * Rank the areas closest to an uncovered path: shared directory prefix, shared
 * tokens with the covered paths, and shared tokens with the name. This is a
 * nudge, not a decision — the model still chooses to extend or open a new area.
 */
export function nearbyDomains(
  domains: DomainRecord[],
  target: string,
  limit = 3,
): Nearby[] {
  const targetTokens = new Set(tokens(target))
  const ranked: Nearby[] = []
  for (const domain of domains) {
    let best = 0
    let reason = ''
    const nameTokens = new Set(tokens(domain.name))
    for (const area of domain.paths) {
      const { count, prefix } = commonSegments(target, area)
      if (count > 0) {
        const score = count * 2
        if (score > best) {
          best = score
          reason = `同在 ${prefix}`
        }
      }
      const areaTokens = new Set(tokens(area))
      let shared = 0
      let sharedToken = ''
      for (const token of targetTokens) {
        if (areaTokens.has(token)) {
          shared += 1
          sharedToken ||= token
        }
      }
      if (shared > 0) {
        const score = shared * 3
        if (score > best) {
          best = score
          reason = `共享「${sharedToken}」`
        }
      }
      let sharedName = 0
      let sharedNameToken = ''
      for (const token of targetTokens) {
        if (nameTokens.has(token)) {
          sharedName += 1
          sharedNameToken ||= token
        }
      }
      if (sharedName > 0) {
        const score = sharedName * 4
        if (score > best) {
          best = score
          reason = `名字含「${sharedNameToken}」`
        }
      }
    }
    if (best > 0) ranked.push({ domain, score: best, reason })
  }
  return ranked.sort((a, b) => b.score - a.score).slice(0, limit)
}

/** `「NAS 与访问通道」（NAS.md、NAS_OPENAPI.md）` */
export function formatNearby(list: Nearby[]): string {
  return list.map(item => `「${item.domain.name}」（${item.domain.paths.join('、')}）`).join('；')
}
