/** Hooks: freshness hint, read-set tracking, write-scope routing, history lines. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { evaluateGate, writeIntentOf } from './gate.js'
import { enabledForAgent, isWorkspaceEnabled } from './enabled.js'
import { absoluteTarget, forgetRead, recordRead, takeHint } from './hint.js'
import { appendHistory } from './history.js'
import { displayPath, isInside } from './paths.js'
import { createProposal } from './proposals.js'
import { domainForPath, readDomains } from './store.js'
import { teamClaims } from './teams.js'
import type { EvergreenConfig } from './types.js'
import { isLocalExecution, stateRootOf, workingDirectoryOf } from './workspace.js'

/** Tool hooks carry an exec; resolve its workspace and apply the activation policy. */
function workspaceEnabledOf(ctx: Context, exec: any): boolean {
  return isLocalExecution(ctx, exec) && isWorkspaceEnabled(stateRootOf(ctx, exec))
}

/** The file a read-like tool actually loaded. */
function readTargetOf(name: string, args: unknown): string | undefined {
  const record = typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
  if (name === 'read') {
    const target = record.file_path
    return typeof target === 'string' && target.length > 0 ? target : undefined
  }
  if (name === 'str_replace_editor' && record.command === 'view') {
    const target = record.path
    return typeof target === 'string' && target.length > 0 ? target : undefined
  }
  return undefined
}

function canReplayTool(name: string): boolean {
  return name === 'write' || name === 'edit' || name === 'str_replace_editor'
}

function replayHint(name: string): string {
  return canReplayTool(name)
    ? '审阅后用 evergreen_apply_proposal 应用'
    : '这类工具的提案只记录不自动重放，请审阅后人工应用'
}

/** The local absolute path behind an fs-intent target; undefined for remote-only targets. */
function fsTargetPath(target: any, base: string): string | undefined {
  const key = target?.targetKey
  if (typeof key === 'string' && path.isAbsolute(key)) return path.resolve(key)
  const display = target?.displayPath
  if (typeof display === 'string' && display.length > 0) return path.resolve(base, display)
  return undefined
}

/** A tool execution that can be tied to an Agent and a workspace. */
function toolActor(actor: any): boolean {
  return typeof actor?.name === 'string' && actor.name.length > 0 && actor?.agent?.session !== undefined
}

/**
 * Fallback for tools the tool-name gate does not know (for example a future DSH file editor).
 * Tool-level interception stays authoritative for the built-in write/edit/apply_patch families
 * because it can reject an entire patch before any operation runs.
 */
async function gateFsIntent(
  ctx: Context,
  target: any,
  actor: any,
  next: () => Promise<unknown>,
): Promise<unknown> {
  if (!toolActor(actor)) return next()
  if (writeIntentOf(actor.name, actor.arguments)) return next()
  if (!workspaceEnabledOf(ctx, actor)) return next()

  const ws = stateRootOf(ctx, actor)
  const base = workingDirectoryOf(ctx, actor)
  const abs = fsTargetPath(target, base)
  if (abs === undefined || !isInside(ws, abs)) return next()

  const domains = await readDomains(ws)
  const claims = teamClaims(ctx, actor.agent, ws, [abs], ws)
  const outcome = evaluateGate({ ws, base: ws, domains, targets: [abs], claims })
  if (outcome.allow) return next()
  if (actor.signal?.aborted) throw new Error('写入未执行：调用已取消')

  const reason = outcome.reasons[0] ?? '目标未被任何领域覆盖'
  let record
  try {
    record = await createProposal(ws, {
      tool: actor.name,
      target: displayPath(ws, abs),
      reason,
      args: typeof actor.arguments === 'object' && actor.arguments !== null ? actor.arguments : {},
    })
  } catch {
    throw new Error(`写入未执行：${reason}（提案落盘失败）`)
  }
  throw new Error(
    `写入未执行：${reason}。已保存为提案 ${record.id}（.dsh-evergreen/proposals/）。`
    + `不要重试原写入；${replayHint(actor.name)}。`,
  )
}

export function installHooks(ctx: Context, config: EvergreenConfig): void {
  // 1) Track reads so the freshness hint knows what this session actually loaded.
  ctx.effect(() => ctx.on('tools/post-execute', async (exec, result, next) => {
    if (!workspaceEnabledOf(ctx, exec)) return next()
    const decision = await next()
    if (result.isError) return decision
    const session = exec.agent?.session
    if (!session) return decision
    const ws = stateRootOf(ctx, exec)
    const base = workingDirectoryOf(ctx, exec)
    const readTarget = readTargetOf(exec.name, exec.arguments)
    if (readTarget !== undefined) {
      const abs = absoluteTarget(ws, readTarget, base)
      if (!abs) return decision
      try {
        recordRead(session, abs, (await fs.stat(abs)).mtimeMs)
      } catch {
        // A failed read leaves no stale knowledge behind.
      }
      return decision
    }
    const intent = writeIntentOf(exec.name, exec.arguments)
    if (intent) {
      const domains = config.historyEnabled ? await readDomains(ws) : []
      for (const target of intent.targets) {
        const abs = absoluteTarget(ws, target, base)
        if (!abs) continue
        forgetRead(session, abs)
        if (!config.historyEnabled) continue
        const domain = domainForPath(domains, ws, abs)
        if (!domain) continue
        try {
          await appendHistory(ws, domain.name, displayPath(ws, abs), intent.tool)
        } catch {
          // History is best-effort; a failed append never fails the write.
        }
      }
    }
    return decision
  }), 'dsh-evergreen: read set and history')

  // 2) Read-before-decision: one line per step, only for files that changed.
  if (config.hintEnabled) {
    ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
      if (!enabledForAgent(ctx, payload?.agent)) return next()
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      const session = payload.agent?.session
      if (!session) return decision
      const hint = await takeHint(session, stateRootOf(ctx, { agent: payload.agent }))
      if (!hint) return decision
      const message = createUserMessage({
        content: [{ type: 'text', text: hint }],
        source: { kind: 'user' },
      })
      return { ...decision, messages: [...decision.messages, message] }
    }), 'dsh-evergreen: freshness hint')
  }

  // 3) Write routing: a call to a path no domain covers becomes a proposal,
  //    never a silent write and never an approval prompt.
  if (config.gateEnabled) {
    ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
      if (!workspaceEnabledOf(ctx, exec)) return next()
      const intent = writeIntentOf(exec.name, exec.arguments)
      if (!intent) return next()
      const ws = stateRootOf(ctx, exec)
      const base = workingDirectoryOf(ctx, exec)
      const domains = await readDomains(ws)
      const claims = teamClaims(ctx, exec.agent, ws, intent.targets, base)
      const outcome = evaluateGate({ ws, base, domains, targets: intent.targets, claims })
      if (outcome.allow) return next()
      if (exec.signal.aborted) return { kind: 'cancel' }

      const created: string[] = []
      const reasons: string[] = []
      for (const [index, abs] of outcome.outOfScope.entries()) {
        const reason = outcome.reasons[index] ?? '目标未被任何领域覆盖'
        try {
          const record = await createProposal(ws, {
            tool: intent.tool,
            target: displayPath(ws, abs),
            reason,
            args: intent.args,
          })
          created.push(record.id)
        } catch {
          reasons.push(`${displayPath(ws, abs)} 未被任何领域覆盖，且提案落盘失败`)
          continue
        }
        reasons.push(reason)
      }
      if (created.length === 0) {
        return { kind: 'deny', reason: `写入未执行：${reasons.join('；')}` }
      }
      return {
        kind: 'deny',
        reason: `写入未执行：${reasons.join('；')}。已保存为提案 ${created.join('、')}`
          + `（.dsh-evergreen/proposals/）。不要重试原写入；${replayHint(intent.tool)}，`
          + `长期区域可先用 evergreen_open_domain 开领域。`,
      }
    }), 'dsh-evergreen: write scope gate')

    // Future file tools reach the filesystem through these intent slots. Covering them here
    // means a new DSH editor does not silently bypass the gate just because its name changed.
    for (const event of ['fs/write-intent', 'fs/edit-intent', 'fs/delete-intent']) {
      ctx.effect(
        () => (ctx as any).on(event, (target: any, actor: any, next: () => Promise<unknown>) => {
          return gateFsIntent(ctx, target, actor, next)
        }),
        `dsh-evergreen: ${event} fallback gate`,
      )
    }
  }
}
