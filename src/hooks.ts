/** Hooks: freshness hint, read-set tracking, write-scope routing, history lines. */

import { promises as fs } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { evaluateGate, writeIntentOf } from './gate.js'
import { absoluteTarget, forgetRead, recordRead, takeHint } from './hint.js'
import { appendHistory } from './history.js'
import { displayPath, workspaceOf } from './paths.js'
import { createProposal } from './proposals.js'
import { domainForPath, readDomains } from './store.js'
import { teamClaims } from './teams.js'
import type { EvergreenConfig } from './types.js'

const READ_TOOLS = new Set(['read'])
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch'])

function toolTarget(exec: any): string | undefined {
  const args = exec?.arguments
  if (typeof args?.file_path === 'string') return args.file_path
  return undefined
}

export function installHooks(ctx: Context, config: EvergreenConfig): void {
  // 1) Track reads so the freshness hint knows what this session actually loaded.
  ctx.effect(() => ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (result.isError) return decision
    const session = exec.agent?.session
    if (!session) return decision
    const ws = workspaceOf(exec)
    if (READ_TOOLS.has(exec.name)) {
      const target = toolTarget(exec)
      const abs = target ? absoluteTarget(ws, target) : undefined
      if (!abs) return decision
      try {
        recordRead(session, abs, (await fs.stat(abs)).mtimeMs)
      } catch {
        // A failed read leaves no stale knowledge behind.
      }
      return decision
    }
    if (WRITE_TOOLS.has(exec.name)) {
      const intent = writeIntentOf(exec.name, exec.arguments)
      if (!intent) return decision
      const domains = await readDomains(ws)
      for (const target of intent.targets) {
        const abs = absoluteTarget(ws, target)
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
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      const session = payload.agent?.session
      if (!session) return decision
      const hint = await takeHint(session, workspaceOf({ agent: payload.agent }))
      if (!hint) return decision
      const message = createUserMessage({
        content: [{ type: 'text', text: hint }],
        source: { kind: 'user' },
      })
      return { ...decision, messages: [...decision.messages, message] }
    }), 'dsh-evergreen: freshness hint')
  }

  // 3) Write routing: outside every domain write scope a call becomes a proposal,
  //    never a silent write and never an approval prompt.
  if (config.gateEnabled) {
    ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
      const intent = writeIntentOf(exec.name, exec.arguments)
      if (!intent) return next()
      const ws = workspaceOf(exec)
      const domains = await readDomains(ws)
      if (domains.length === 0) return next()
      const claims = teamClaims(ctx, exec.agent, ws, intent.targets)
      const outcome = evaluateGate({ ws, domains, targets: intent.targets, claims })
      if (outcome.allow) return next()
      if (exec.signal.aborted) return { kind: 'cancel' }

      const created: string[] = []
      const reasons: string[] = []
      for (const [index, abs] of outcome.outOfScope.entries()) {
        const reason = outcome.reasons[index] ?? '目标不在任何领域的写权内'
        try {
          const record = await createProposal(ws, {
            tool: intent.tool,
            target: displayPath(ws, abs),
            reason,
            args: intent.args,
          })
          created.push(record.id)
        } catch {
          reasons.push(`${displayPath(ws, abs)} 不在写权内，且提案落盘失败`)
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
          + `（.dsh/memory/proposals/）。不要重试原写入；审阅后用 evergreen_apply_proposal 应用，`
          + `长期区域可先用 evergreen_open_domain 开领域。`,
      }
    }), 'dsh-evergreen: write scope gate')
  }
}
