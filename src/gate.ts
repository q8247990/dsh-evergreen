/** Which writes fall inside a named area, and which become reviewable proposals. */

import path from 'node:path'
import { nearbyDomains, formatNearby } from './nearby.js'
import { displayPath, isInside, memoryDir } from './paths.js'
import { domainForPath } from './store.js'
import type { DomainRecord } from './types.js'

/** The instruction layer is human-curated: writes only ever become proposals. */
const INSTRUCTIONS_FILE = 'AGENTS.md'

/** One intercepted tool call and the workspace files it would touch. */
export interface WriteIntent {
  tool: string
  targets: string[]
  args: Record<string, unknown>
}

const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm
const PATCH_MOVE = /^\*\*\* Move to: (.+)$/gm

function patchTargets(input: unknown): string[] {
  if (typeof input !== 'string') return []
  const targets = new Set<string>()
  for (const regex of [PATCH_FILE, PATCH_MOVE]) {
    for (const match of input.matchAll(regex)) {
      const target = match[1]?.trim()
      if (target) targets.add(target)
    }
  }
  return [...targets]
}

/** Extract the write intent of a tool call; undefined when the tool cannot mutate files. */
export function writeIntentOf(name: string, args: unknown): WriteIntent | undefined {
  const record = typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
  if (name === 'write' || name === 'edit') {
    const target = record.file_path
    if (typeof target !== 'string' || target.length === 0) return undefined
    return { tool: name, targets: [target], args: record }
  }
  if (name === 'apply_patch') {
    const targets = patchTargets(record.input)
    if (targets.length === 0) return undefined
    return { tool: name, targets, args: record }
  }
  return undefined
}

export interface GateInput {
  ws: string
  domains: DomainRecord[]
  targets: string[]
  /** Absolute path → description of a Team task that claims it. */
  claims?: ReadonlyMap<string, string>
}

export type GateOutcome =
  | { allow: true }
  | { allow: false; reasons: string[]; outOfScope: string[] }

function memoryExempt(ws: string, abs: string): boolean {
  const memory = path.resolve(memoryDir(ws))
  if (abs === memory || !abs.startsWith(memory + path.sep)) return false
  return path.basename(abs) !== 'domains.json'
}

export function isInstructions(abs: string): boolean {
  return path.basename(abs) === INSTRUCTIONS_FILE
}

/**
 * Decide whether every in-workspace target is covered by a named area. Overlaps
 * are legal; coverage only needs one domain. An uncovered target becomes a
 * proposal — the shape that lets the dream consolidate unnamed corners later.
 */
export function evaluateGate(input: GateInput): GateOutcome {
  const { ws, domains, targets, claims } = input
  const reasons: string[] = []
  const outOfScope: string[] = []
  for (const target of targets) {
    const abs = path.resolve(ws, target)
    if (!isInside(ws, abs)) continue
    if (memoryExempt(ws, abs)) continue
    const rel = displayPath(ws, abs)
    if (isInstructions(abs)) {
      outOfScope.push(abs)
      reasons.push(`${rel} 是指令层，写入只走提案`)
      continue
    }
    if (abs === path.resolve(memoryDir(ws), 'domains.json')) {
      outOfScope.push(abs)
      reasons.push(`${rel} 是领域注册表，请用 evergreen_open_domain 修改`)
      continue
    }
    if (domainForPath(domains, ws, abs)) continue
    outOfScope.push(abs)
    const claim = claims?.get(abs)
    if (claim) {
      reasons.push(`${rel} ${claim}`)
    } else if (domains.length === 0) {
      reasons.push(`${rel} 还没有被任何领域覆盖；工作区还没有领域，先用 evergreen_open_domain 开一个`)
    } else {
      const nearby = nearbyDomains(domains, rel)
      reasons.push(nearby.length > 0
        ? `${rel} 还没有被任何领域覆盖（相近：${formatNearby(nearby)}）`
        : `${rel} 还没有被任何领域覆盖`)
    }
  }
  return outOfScope.length === 0 ? { allow: true } : { allow: false, reasons, outOfScope }
}
