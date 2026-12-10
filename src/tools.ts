/** Model-facing tools: areas, index, proposals, history, dreams, teams. */

import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerDreamTool } from './dream.js'
import { appendHistoryNote } from './history.js'
import { displayPath, isInside } from './paths.js'
import { applyProposal, listProposals, proposalsDir } from './proposals.js'
import { rebuildIndex } from './index-gen.js'
import {
  archiveDisplay,
  mergeDomains,
  openDomain,
  removeDomain,
  renameDomain,
} from './lifecycle.js'
import { domainForPath, readDomains } from './store.js'
import { registerTeamsTool } from './teams.js'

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
    name: 'evergreen_open_domain',
    description:
      '为一块区域开一个领域。遇到还没被覆盖的路径就开一个；已被覆盖的路径会复用现有领域，不会重复开。'
      + '领域只是一个命名区域 + 一组可写路径，没有所有者概念。梦会定期合并重复/重叠的领域。',
    parameters: {
      paths: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '要覆盖的路径（工作区相对），文件或目录均可，如 HOSTS.md 或 docs/inference',
      },
      id: {
        type: 'string',
        description: '可选 id（小写字母/数字/._-）；省略时从第一个路径自动生成。指定已存在的 id 表示把路径并入该领域。',
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      if (args.id !== undefined && !DOMAIN_ID.test(args.id)) {
        return `领域 id 不合法：${args.id}（只允许小写字母、数字、点、下划线、连字符）`
      }
      const paths: string[] = []
      for (const input of args.paths) {
        const rel = normalizeRel(ws, input)
        if (!rel) return `路径必须位于工作区内且不能是工作区根：${input}`
        if (!paths.includes(rel)) paths.push(rel)
      }
      if (paths.length === 0) return '至少需要一个路径。'
      const result = await openDomain(ws, paths, args.id)
      if (!result.created) {
        if (result.domain) {
          return `已把 ${paths.join(', ')} 并入领域 ${result.domain.id}；索引 ${result.docCount} 篇文档。`
        }
        const docHint = result.docCount > 0 ? `索引 ${result.docCount} 篇文档。` : ''
        return `${paths.join(', ')} 已由 ${result.ids.join('、')} 覆盖，未新开领域。${docHint}`
      }
      return `已开领域 ${result.domain!.id}：${result.domain!.paths.join(', ')}；`
        + `索引 ${result.docCount} 篇文档。`
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_domains',
    description: '列出当前工作区已开的所有领域及其覆盖的路径。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const ws = readAgentWorkspace(exec)
      const domains = await readDomains(ws)
      if (domains.length === 0) return `工作区 ${ws} 还没有领域（evergreen_open_domain）。`
      const lines = domains.map(domain => `- ${domain.id}：${domain.paths.join('、')}`)
      return `${domains.length} 个领域\n${lines.join('\n')}`
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_merge_domains',
    description:
      '把一个或多个领域合并进目标领域：路径取并集，历史追加进目标后归档，重建索引。'
      + '文档不搬家、不删除；重叠是允许的，梦会继续合并。',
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
      return `已把 ${result.merged?.join('、')} 并进 ${result.record.id}：${result.record.paths.join(', ')}；`
        + `索引 ${result.docCount} 篇文档。`
        + (archived.length > 0 ? `历史已归档：${archived}。` : '')
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_rename_domain',
    description: '重命名领域 id：注册表与历史文件一起改名，覆盖的路径不变。',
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
      '从注册表移除一个领域：文档原地保留（不再被该领域覆盖），历史移入 archive。'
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
    description: '重建 .dsh/memory/index.md：按领域汇总覆盖路径、文档清单与最后更新时间。',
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
    description: '列出写入提案：没有被任何领域覆盖、或落在指令层的写入会先存成提案。',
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
      '应用一个 pending 提案：把当时被拦截的写入真正落盘。目标仍未被领域覆盖时默认拒绝，'
      + '确认要落盘才加 force。',
    parameters: {
      id: { type: 'string', required: true, description: '提案 id，如 p-20261210-005201-ab12' },
      force: { type: 'boolean', description: '目标仍未被任何领域覆盖时也应用' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      const domains = await readDomains(ws)
      const all = await listProposals(ws)
      const record = all.find(item => item.id === args.id)
      if (!record) return `没有提案 ${args.id}（见 ${displayPath(ws, proposalsDir(ws))}）`
      const abs = path.resolve(ws, record.target)
      const covered = domainForPath(domains, ws, abs) !== undefined
      if (!covered && args.force !== true) {
        return `目标 ${record.target} 仍未被任何领域覆盖；确认要落盘请用 force: true，或先 evergreen_open_domain。`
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
