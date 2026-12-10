/** Model-facing tools: areas, index, proposals, history, dreams, teams. */

import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerDreamTool } from './dream.js'
import { appendHistoryNote } from './history.js'
import { formatNearby } from './nearby.js'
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

/** A name is the semantic handle: require something a model could match on. */
function cleanName(value: string): string | undefined {
  const name = value.trim()
  if (name.length === 0 || name.length > 80) return undefined
  if (/[\u0000-\u001f]/.test(name)) return undefined
  return name
}

/** Register every tool whose service is always available; dreams and teams mount on demand. */
export function registerTools(ctx: Context, config: { hintEnabled: boolean }): void {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_open_domain',
    description:
      '开一个领域，或把路径并进已有领域。领域是「自然语言名字 + 一组路径」：没有 owner、没有 id。'
      + '名字是之后检索和合并的依据，请用能说明这块知识的话（如「NAS 与访问通道」）。'
      + '路径已被覆盖时会直接复用，不会重复开；新开时会列出相近领域供参考。',
    parameters: {
      name: {
        type: 'string',
        required: true,
        description: '领域名字（自然语言，工作区内唯一），如 "NAS 与访问通道" 或 "推理栈"',
      },
      paths: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '要覆盖的路径（工作区相对），文件或目录均可，如 NAS.md 或 docs/inference',
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      const name = cleanName(args.name)
      if (!name) return '领域名字不能为空、不能超过 80 字符、不能含控制字符。'
      const paths: string[] = []
      for (const input of args.paths) {
        const rel = normalizeRel(ws, input)
        if (!rel) return `路径必须位于工作区内且不能是工作区根：${input}`
        if (!paths.includes(rel)) paths.push(rel)
      }
      if (paths.length === 0) return '至少需要一个路径。'

      const result = await openDomain(ws, name, paths)
      if (!result.created) {
        if (result.domain) {
          return `已把 ${paths.join(', ')} 并入领域「${result.domain.name}」；索引 ${result.docCount} 篇文档。`
        }
        const covered = (result.coveredBy ?? result.names).map(item => `「${item}」`).join('、')
        return `这些路径已由 ${covered} 覆盖，未新开（你给的名字「${name}」未使用）。`
      }
      const nearby = formatNearby(result.nearby)
      return `已开领域「${name}」：${result.domain!.paths.join(', ')}；索引 ${result.docCount} 篇文档。`
        + (nearby.length > 0 ? `\n相近领域：${nearby}——若其实属于它们，用 evergreen_merge_domains 合并。` : '')
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_domains',
    description: '列出当前工作区已开的所有领域：名字 + 覆盖的路径。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const ws = readAgentWorkspace(exec)
      const domains = await readDomains(ws)
      if (domains.length === 0) return `工作区 ${ws} 还没有领域（evergreen_open_domain）。`
      const lines = domains.map(domain => `- 「${domain.name}」：${domain.paths.join('、')}`)
      return `${domains.length} 个领域\n${lines.join('\n')}`
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_merge_domains',
    description:
      '把一个或多个领域合并进目标领域：路径取并集，历史追加进目标后归档，重建索引。'
      + '文档不搬家、不删除；重叠是允许的，梦会继续合并。',
    parameters: {
      into: { type: 'string', required: true, description: '保留的领域名字' },
      from: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '被合并的领域名字（可多个），合并后从注册表移除',
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      if (args.from.includes(args.into)) return 'from 不能包含 into。'
      const result = await mergeDomains(ws, args.into, args.from)
      if (!result.ok || !result.record) return `合并失败：${result.error}`
      const archived = (result.archivedHistory ?? []).map(file => archiveDisplay(ws, file)).join('、')
      return `已把 ${result.merged?.map(name => `「${name}」`).join('、')} 并进「${result.record.name}」：`
        + `${result.record.paths.join(', ')}；索引 ${result.docCount} 篇文档。`
        + (archived.length > 0 ? `历史已归档：${archived}。` : '')
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_rename_domain',
    description: '重命名领域：注册表与历史文件一起改名，覆盖的路径不变。',
    parameters: {
      from: { type: 'string', required: true, description: '当前领域名字' },
      to: { type: 'string', required: true, description: '新名字（必须未被占用）' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      const to = cleanName(args.to)
      if (!to) return '新名字不能为空、不能超过 80 字符、不能含控制字符。'
      const result = await renameDomain(ws, args.from, to)
      if (!result.ok || !result.record) return `重命名失败：${result.error}`
      const archived = result.archivedHistory ? archiveDisplay(ws, result.archivedHistory) : ''
      return `已把领域「${args.from}」重命名为「${result.record.name}」；索引 ${result.docCount} 篇文档。`
        + (archived ? `旧历史归档在 ${archived}。` : '')
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_remove_domain',
    description:
      '从注册表移除一个领域：文档原地保留（不再被该领域覆盖），历史移入 archive。'
      + '只在领域确实废弃或已合并后使用。',
    parameters: {
      name: { type: 'string', required: true, description: '要移除的领域名字' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      const result = await removeDomain(ws, args.name)
      if (!result.ok || !result.record) return `移除失败：${result.error}`
      const archived = result.archivedHistory ? archiveDisplay(ws, result.archivedHistory) : ''
      return `已移除领域「${args.name}」；文档保留在原路径，索引 ${result.docCount} 篇文档。`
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
      domain: { type: 'string', required: true, description: '领域名字' },
      note: { type: 'string', required: true, description: '一句话说明，如「推理栈切到 512K 上下文」' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = readAgentWorkspace(exec)
      const domains = await readDomains(ws)
      if (!domains.some(domain => domain.name === args.domain)) return `没有领域「${args.domain}」`
      await appendHistoryNote(ws, args.domain, args.note)
      return `已记录到领域「${args.domain}」的历史`
    },
  })))

  ctx.inject(['schedule'], (scoped) => registerDreamTool(scoped))
  ctx.inject(['agentTeams'], (scoped) => registerTeamsTool(scoped))
}
