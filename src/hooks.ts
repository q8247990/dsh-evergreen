/** Hooks: freshness hint, read-set tracking, write-scope routing, history lines. */

import { promises as fs } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { evaluateGate, writeIntentOf } from './gate.js'
import { enabledForAgent, isWorkspaceEnabled } from './enabled.js'
import { absoluteTarget, forgetRead, recordRead, takeHint } from './hint.js'
import { appendHistory } from './history.js'
import { displayPath, workspaceOf } from './paths.js'
import { createProposal } from './proposals.js'
import { domainForPath, readDomains } from './store.js'
import { teamClaims } from './teams.js'
import type { EvergreenConfig } from './types.js'

/** Tool hooks carry an exec; resolve its workspace and apply the activation policy. */
function workspaceEnabledOf(exec: any, config: EvergreenConfig): boolean {
  return isWorkspaceEnabled(workspaceOf(exec), config)
}

function filePathOf(exec: any): string | undefined {
  const target = exec?.arguments?.file_path
  return typeof target === 'string' ? target : undefined
}

export function installHooks(ctx: Context, config: EvergreenConfig): void {
  // 1) Track reads so the freshness hint knows what this session actually loaded.
  ctx.effect(() => ctx.on('tools/post-execute', async (exec, result, next) => {
    if (!workspaceEnabledOf(exec, config)) return next()
    const decision = await next()
    if (result.isError) return decision
    const session = exec.agent?.session
    if (!session) return decision
    const ws = workspaceOf(exec)
    if (exec.name === 'read') {
      const target = filePathOf(exec)
      const abs = target ? absoluteTarget(ws, target) : undefined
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
      if (!enabledForAgent(payload?.agent, config)) return next()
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

  // 3) Write routing: a call to a path no domain covers becomes a proposal,
  //    never a silent write and never an approval prompt.
  if (config.gateEnabled) {
    ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
      if (!workspaceEnabledOf(exec, config)) return next()
      const intent = writeIntentOf(exec.name, exec.arguments)
      if (!intent) return next()
      const ws = workspaceOf(exec)
      const domains = await readDomains(ws)
      const claims = teamClaims(ctx, exec.agent, ws, intent.targets)
      const outcome = evaluateGate({ ws, domains, targets: intent.targets, claims })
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
          + `（.dsh-evergreen/proposals/）。不要重试原写入；审阅后用 evergreen_apply_proposal 应用，`
          + `长期区域可先用 evergreen_open_domain 开领域。`,
      }
    }), 'dsh-evergreen: write scope gate')
  }
}
