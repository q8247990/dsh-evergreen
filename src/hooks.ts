/** Hooks: read-before-decision freshness hint and write-scope routing. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { displayPath, isWithin, workspaceOf } from './paths.js'
import { readDomains } from './store.js'
import type { EvergreenConfig } from './types.js'

/** Tools that mutate files; each carries its target in `path` or `file_path`. */
const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor'])
/** Tools that read a file and therefore enter the session read-set. */
const READ_TOOLS = new Set(['read'])

/** Session-scoped snapshot of files read in this session: absolute path → mtime. */
const readSets = new WeakMap<object, Map<string, number>>()

function readSetOf(session: object): Map<string, number> {
  let set = readSets.get(session)
  if (!set) {
    set = new Map()
    readSets.set(session, set)
  }
  return set
}

function targetOf(args: any): string | undefined {
  for (const key of ['path', 'file_path', 'filePath', 'target']) {
    if (typeof args?.[key] === 'string') return args[key]
  }
  return undefined
}

function clockOf(mtimeMs: number): string {
  return new Date(mtimeMs).toTimeString().slice(0, 5)
}

async function buildHint(session: object, ws: string): Promise<string | undefined> {
  const set = readSetOf(session)
  if (set.size === 0) return undefined
  const changed: Array<{ rel: string; time: string }> = []
  for (const [abs, seenMtime] of set) {
    let mtime: number
    try {
      mtime = (await fs.stat(abs)).mtimeMs
    } catch {
      changed.push({ rel: displayPath(ws, abs), time: '已不存在' })
      set.delete(abs)
      continue
    }
    if (mtime > seenMtime) {
      changed.push({ rel: displayPath(ws, abs), time: clockOf(mtime) })
      set.delete(abs)
    }
  }
  if (changed.length === 0) return undefined
  const shown = changed.slice(0, 3)
  const names = shown.map(item => `${item.rel}(${item.time})`).join('、')
  const suffix = changed.length > shown.length ? ` 等 ${changed.length} 个` : ''
  return `[记忆] 已读文件有更新：${names}${suffix}；需要最新内容请重读。`
}

/** Append one user-visible notice message to the admitted step. */
function withNotice(decision: any, text: string): any {
  const message = { role: 'user', content: [{ type: 'text', text }] }
  return { ...decision, messages: [...(decision.messages ?? []), message] }
}

export function installHooks(ctx: any, config: EvergreenConfig): void {
  // 1) Track reads so the freshness hint knows what this session actually loaded.
  ctx.effect(() => ctx.on('tools/post-execute', async (exec: any, next: any) => {
    const decision = await next()
    if (!READ_TOOLS.has(exec?.name)) return decision
    const target = targetOf(exec?.arguments)
    const session = exec?.agent?.session
    if (!target || !session) return decision
    const ws = workspaceOf(exec)
    try {
      const stat = await fs.stat(path.resolve(ws, target))
      readSetOf(session).set(path.resolve(ws, target), stat.mtimeMs)
    } catch {
      // A failed read leaves no stale knowledge behind.
    }
    return decision
  }), 'dsh-evergreen: track reads')

  // 2) Read-before-decision: one line per step, only for files that changed.
  if (config.hintEnabled) {
    ctx.effect(() => ctx.on('agent/pre-step', async ({ agent }: any, next: any) => {
      const decision = await next()
      if (decision?.kind !== 'enter') return decision
      const session = agent?.session
      if (!session) return decision
      const hint = await buildHint(session, workspaceOf(agent))
      return hint ? withNotice(decision, hint) : decision
    }), 'dsh-evergreen: freshness hint')
  }

  // 3) Write routing: outside every domain's write scope the call asks instead of silently landing.
  if (config.gateEnabled) {
    ctx.effect(() => ctx.on('tools/pre-execute', async (exec: any, next: any) => {
      if (!WRITE_TOOLS.has(exec?.name)) return next()
      const target = targetOf(exec?.arguments)
      if (!target) return next()
      const ws = workspaceOf(exec)
      const domains = await readDomains(ws)
      if (domains.length === 0) return next()
      const abs = path.resolve(ws, target)
      const allowed = domains.some(domain =>
        domain.writeScopes.some(scope => isWithin(ws, abs, scope)))
      if (allowed) return next()
      return {
        kind: 'ask',
        reason: `写入不在任何领域的写权内：${displayPath(ws, abs)}`,
        displayReason: {
          en: 'This write falls outside every registered domain write scope. Allow it anyway?',
          zh: '这次写入不在任何领域的写权范围内，仍要允许吗？',
        },
      }
    }), 'dsh-evergreen: write scope gate')
  }
}
