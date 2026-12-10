/** Model-facing tools: domains, index, proposals, history, dreams, teams. */

import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerDreamTool } from './dream.js'
import { appendHistoryNote } from './history.js'
import { displayPath, homeDomainOf, isInside } from './paths.js'
import { applyProposal, listProposals, proposalsDir } from './proposals.js'
import { rebuildIndex } from './index-gen.js'
import {
  archiveDisplay,
  formatConflicts,
  mergeDomains,
  registryConflicts,
  removeDomain,
  renameDomain,
  upsertDomain,
} from './lifecycle.js'
import { domainForPath, readDomains } from './store.js'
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
      const result = await upsertDomain(ws, record)
      if (result.conflicts.length > 0) {
        return `领域 ${record.id} 未注册：${formatConflicts(result.conflicts)}。`
          + '写权必须互不重叠；请先合并领域（evergreen_merge_domains）或调整根路径。'
      }
      return `已${result.created ? '注册' : '更新'}领域 ${record.id}：roots ${record.roots.join(', ')}；`
        + `写权 ${record.writeScopes.join(', ')}。当前 ${result.domains.length} 个领域，索引收录 ${result.docCount} 篇文档。`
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
      const conflicts = registryConflicts(domains, ws)
      const warning = conflicts.length > 0 ? `\n注意：${formatConflicts(conflicts)}；请尽快合并。` : ''
      return `${domains.length} 个领域${home ? `；home: ${home.id}` : ''}\n${lines.join('\n')}${warning}`
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_merge_domains',
    description:
      '把一个或多个领域合并进目标领域：根路径与写权取并集，历史追加进目标后归档，重建索引。'
      + '文档不搬家、不删除；合并后的写权若与其他领域重叠会被拒绝。',
    parameters: {
      into: { type: 'string', required: true, description: '保留的领域 id' },
      from: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '被合并的领域 id（可多个），合并后从注册表移除',
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      if (args.from.includes(args.into)) return 'from 不能包含 into。'
      const result = await mergeDomains(ws, args.into, args.from)
      if (!result.ok || !result.record) return `合并失败：${result.error}`
      const archived = (result.archivedHistory ?? []).map(file => archiveDisplay(ws, file)).join('、')
      return `已把 ${result.merged?.join('、')} 合并进 ${result.record.id}：`
        + `roots ${result.record.roots.join(', ')}；写权 ${result.record.writeScopes.join(', ')}；`
        + `索引 ${result.docCount} 篇文档。`
        + (archived.length > 0 ? `历史已归档：${archived}。` : '')
        + (result.ownerNote ? `\n${result.ownerNote}` : '')
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_rename_domain',
    description: '重命名领域 id：注册表与历史文件一起改名，根路径与写权不变。',
    parameters: {
      from: { type: 'string', required: true, description: '当前领域 id' },
      to: { type: 'string', required: true, description: '新领域 id（必须未被占用）' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      if (!DOMAIN_ID.test(args.to)) return `新 id 不合法：${args.to}`
      const result = await renameDomain(ws, args.from, args.to)
      if (!result.ok || !result.record) return `重命名失败：${result.error}`
      const archived = result.archivedHistory ? archiveDisplay(ws, result.archivedHistory) : ''
      return `已把领域 ${args.from} 重命名为 ${result.record.id}；索引 ${result.docCount} 篇文档。`
        + (archived ? `旧历史归档在 ${archived}。` : '')
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_remove_domain',
    description:
      '从注册表移除一个领域：文档原地保留（不再受该领域写权保护），历史移入 archive。'
      + '只在领域确实废弃或已合并后使用。',
    parameters: {
      id: { type: 'string', required: true, description: '要移除的领域 id' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      const result = await removeDomain(ws, args.id)
      if (!result.ok || !result.record) return `移除失败：${result.error}`
      const archived = result.archivedHistory ? archiveDisplay(ws, result.archivedHistory) : ''
      return `已移除领域 ${args.id}；文档保留在原路径，索引 ${result.docCount} 篇文档。`
        + (archived ? `历史归档在 ${archived}。` : '')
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
