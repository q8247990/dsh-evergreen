/** Align Team task write scopes with domain write scopes. */

import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-team'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { enabledForAgent } from './enabled.js'
import { isWithin } from './paths.js'
import { domainForPath, readDomains } from './store.js'
import type { DomainRecord, EvergreenConfig } from './types.js'

interface TeamTask {
  id: string
  subject: string
  status: string
  ownerId?: string
  ownerName?: string
  writeScopes: string[]
}

function listTasks(ctx: any, agent: any): TeamTask[] | undefined {
  if (!agent) return undefined
  try {
    return ctx.agentTeams.listTasks(agent) as TeamTask[]
  } catch {
    return undefined
  }
}

/**
 * Describe Team tasks that claim an uncovered target for another owner.
 * Scopes are advisory, so a claim is a reason to file a proposal, not a hard lock.
 */
export function teamClaims(
  ctx: any,
  agent: any,
  ws: string,
  targets: string[],
): Map<string, string> {
  const claims = new Map<string, string>()
  const tasks = listTasks(ctx, agent)
  if (!tasks) return claims
  const selfId = agent?.session?.header?.id
  for (const target of targets) {
    const abs = path.resolve(ws, target)
    for (const task of tasks) {
      if (task.status !== 'pending' && task.status !== 'in_progress') continue
      if (!task.ownerId || task.ownerId === selfId) continue
      if (!task.writeScopes.some(scope => isWithin(ws, abs, scope))) continue
      claims.set(abs, `已被任务 #${task.id}「${task.subject}」占用（owner: ${task.ownerName ?? task.ownerId}）`)
      break
    }
  }
  return claims
}

function annotate(
  task: TeamTask,
  domains: DomainRecord[],
  ws: string,
): { lines: string[]; missing: number } {
  if (task.writeScopes.length === 0) return { lines: ['   · 未声明写权'], missing: 0 }
  let missing = 0
  const lines = task.writeScopes.map((scope) => {
    const domain = domainForPath(domains, ws, path.resolve(ws, scope))
    if (!domain) missing += 1
    return `   · ${scope} → ${domain ? `「${domain.name}」` : '（无领域）'}`
  })
  return { lines, missing }
}

/** Register `evergreen_teams`; only mounted when the Team service is present. */
export function registerTeamsTool(ctx: Context, settings: EvergreenConfig): void {
  const when = ({ agent }: { agent: unknown }) => enabledForAgent(agent, settings)
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_teams',
    description:
      '把 Team 任务的写权（writeScopes）对齐到领域：列出任务、每个写权归属的领域，'
      + '以及没有落在任何领域的写权。跨领域任务应拆成多条 task。',
    parameters: {
      taskId: { type: 'string', description: '只看一条任务；省略时列出全部' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent) return 'evergreen_teams 需要一个会话上下文。'
      const tasks = listTasks(ctx, agent)
      if (!tasks) return '当前会话不在 Team 根下，或 Team 服务不可用。'
      const filtered = args.taskId ? tasks.filter(task => task.id === args.taskId) : tasks
      if (filtered.length === 0) return args.taskId ? `没有任务 ${args.taskId}。` : '当前 Team 还没有任务。'
      const ws = agent.session.header.cwd ?? process.cwd()
      const domains = await readDomains(ws)
      let misaligned = 0
      const lines: string[] = []
      for (const task of filtered) {
        const annotation = annotate(task, domains, ws)
        misaligned += annotation.missing
        const owner = task.ownerName ?? task.ownerId ?? '未认领'
        lines.push(`#${task.id} [${task.status}] ${task.subject} — owner: ${owner}`)
        lines.push(...annotation.lines)
      }
      const active = filtered.filter(task => task.status === 'pending' || task.status === 'in_progress').length
      lines.unshift(`${filtered.length} 个任务（${active} 个待办）；${misaligned} 个写权没有对应领域。`)
      return lines.join('\n')
    },
  }), { when }))
}
