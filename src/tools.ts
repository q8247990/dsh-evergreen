/** Model-facing tools: domains, index, proposals, history, dreams, teams. */

import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerDreamTool } from './dream.js'
import { appendHistoryNote } from './history.js'
import { displayPath, homeDomainOf, isInside } from './paths.js'
import { applyProposal, listProposals, proposalsDir } from './proposals.js'
import { rebuildIndex } from './index-gen.js'
import { domainForPath, readDomains, writeDomains } from './store.js'
import { registerTeamsTool } from './teams.js'
import type { DomainRecord, DriveMode } from './types.js'

const DRIVE_MODES: readonly DriveMode[] = ['session', 'schedule', 'event']
const DOMAIN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** Workspace-relative, normalized path, or undefined when it escapes the workspace. */
function normalizeRel(ws: string, input: string): string | undefined {
  const abs = path.resolve(ws, input)
  if (!isInside(ws, abs) || abs === path.resolve(ws)) return undefined
  return displayPath(ws, abs)
}

function text(value: string) {
  return [{ type: 'text' as const, text: value }]
}

function readAgentWorkspace(exec: any): string {
  const cwd = exec?.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

/** Register every tool whose service is always available; dreams and teams mount on demand. */
export function registerTools(ctx: Context, config: { hintEnabled: boolean }): void {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_register_domain',
    description:
      '注册或更新一个领域：领域是工作区内的知识所有权单元（根路径 / 归属 / 写权 / 驱动方式）。'
      + '写权决定哪些写入直接落盘；写权之外会自动转成提案。注册后重建 .dsh/memory/index.md。',
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: '领域 id，小写字母/数字/._-，工作区内唯一，如 hosts / nas / inference',
      },
      owner: { type: 'string', required: true, description: '负责这个领域的人' },
      roots: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '领域根路径（工作区相对），如 HOSTS.md 或 docs/inference',
      },
      writeScopes: {
        type: 'array',
        items: { type: 'string' },
        description: '可写路径前缀（工作区相对）；省略时等于 roots',
      },
      driveMode: {
        type: 'string',
        enum: [...DRIVE_MODES],
        description: '驱动方式：session（人发起）/ schedule（定时）/ event（事件）',
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      if (!DOMAIN_ID.test(args.id)) {
        return `领域 id 不合法：${args.id}（只允许小写字母、数字、点、下划线、连字符）`
      }
      const roots: string[] = []
      for (const root of args.roots) {
        const rel = normalizeRel(ws, root)
        if (!rel) return `根路径必须位于工作区内且不能是工作区根：${root}`
        if (!roots.includes(rel)) roots.push(rel)
      }
      if (roots.length === 0) return '至少需要一个根路径。'
      const scopes: string[] = []
      for (const scope of args.writeScopes ?? roots) {
        const rel = normalizeRel(ws, scope)
        if (!rel) return `写权路径必须位于工作区内：${scope}`
        if (!scopes.includes(rel)) scopes.push(rel)
      }
      const record: DomainRecord = {
        id: args.id,
        owner: args.owner,
        roots,
        writeScopes: scopes,
        driveMode: args.driveMode && DRIVE_MODES.includes(args.driveMode) ? args.driveMode : 'session',
      }
      const domains = await readDomains(ws)
      const existing = domains.findIndex(domain => domain.id === record.id)
      const updated = existing >= 0
      if (updated) domains[existing] = record
      else domains.push(record)
      await writeDomains(ws, domains)
      const index = await rebuildIndex(ws, domains)
      return `已${updated ? '更新' : '注册'}领域 ${record.id}：roots ${record.roots.join(', ')}；`
        + `写权 ${record.writeScopes.join(', ')}。当前 ${domains.length} 个领域，索引收录 ${index.docCount} 篇文档。`
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_domains',
    description: '列出当前工作区已注册的领域，标出本会话的 home 领域（其根路径包含会话目录）。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const ws = readAgentWorkspace(exec)
      const domains = await readDomains(ws)
      if (domains.length === 0) return `工作区 ${ws} 还没有注册领域（evergreen_register_domain）。`
      const cwd = exec.agent?.session?.header?.cwd
      const home = cwd ? homeDomainOf(domains, ws, cwd) : undefined
      const lines = domains.map(domain => {
        const marker = home?.id === domain.id ? ' [home]' : ''
        return `- ${domain.id}${marker}（owner: ${domain.owner}）`
          + ` roots: ${domain.roots.join(', ')}；写权: ${domain.writeScopes.join(', ')}；驱动: ${domain.driveMode}`
      })
      return `${domains.length} 个领域${home ? `；home: ${home.id}` : ''}\n${lines.join('\n')}`
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_index',
    description: '重建 .dsh/memory/index.md：按领域汇总根路径、文档清单与最后更新时间。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const ws = readAgentWorkspace(exec)
      const domains = await readDomains(ws)
      const index = await rebuildIndex(ws, domains)
      return `索引已重建：${domains.length} 个领域、${index.docCount} 篇文档 → .dsh/memory/index.md`
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_proposals',
    description: '列出写入提案：越权或跨任务写权时被拦截的写入，内容保存在 .dsh/memory/proposals/。',
    parameters: {
      status: { type: 'string', enum: ['pending', 'applied', 'all'], description: '默认 pending' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      const all = await listProposals(ws)
      const status = args.status ?? 'pending'
      const shown = status === 'all' ? all : all.filter(record => record.status === status)
      if (shown.length === 0) {
        return all.length === 0 ? '还没有提案。' : `没有 ${status} 提案（共 ${all.length} 个）。`
      }
      const lines = shown.map(record =>
        `- ${record.id} · ${record.status} · ${record.target} · ${record.tool}\n  原因：${record.reason}`)
      return `${shown.length} 个提案（共 ${all.length} 个）\n${lines.join('\n')}`
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_apply_proposal',
    description:
      '应用一个 pending 提案：把当时被拦截的写入真正落盘。默认仍要求目标在领域写权内；'
      + '确认越权时才加 force。',
    parameters: {
      id: { type: 'string', required: true, description: '提案 id，如 p-20261210-005201-ab12' },
      force: { type: 'boolean', description: '目标仍不在任何领域写权内时也应用' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      const domains = await readDomains(ws)
      const all = await listProposals(ws)
      const record = all.find(item => item.id === args.id)
      if (!record) return `没有提案 ${args.id}（见 ${displayPath(ws, proposalsDir(ws))}）`
      const abs = path.resolve(ws, record.target)
      const inScope = domainForPath(domains, ws, abs) !== undefined
      if (!inScope && args.force !== true) {
        return `目标 ${record.target} 仍不在任何领域写权内；确认越权请用 force: true。`
      }
      const result = await applyProposal(ws, args.id)
      return result.ok ? `已应用 ${args.id} → ${result.target}` : `应用失败：${result.error}`
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_history',
    description: '给某个领域的只追加历史写一条说明（为什么改、旧值是什么）。',
    parameters: {
      domain: { type: 'string', required: true, description: '领域 id' },
      note: { type: 'string', required: true, description: '一句话说明，如「推理栈切到 512K 上下文」' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      const domains = await readDomains(ws)
      if (!domains.some(domain => domain.id === args.domain)) return `没有领域 ${args.domain}`
      await appendHistoryNote(ws, args.domain, args.note)
      return `已记录到 .dsh/memory/history/${args.domain}.md`
    },
  })))

  ctx.inject(['schedule'], (scoped) => registerDreamTool(scoped))
  ctx.inject(['agentTeams'], (scoped) => registerTeamsTool(scoped))
}
