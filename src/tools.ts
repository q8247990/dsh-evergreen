/** Model-facing tools: domain registration, listing, index rebuild. */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { rebuildIndex } from './index-gen.js'
import { workspaceOf } from './paths.js'
import { readDomains, writeDomains } from './store.js'
import type { DomainRecord } from './types.js'

const DRIVE_MODES = ['session', 'schedule', 'event'] as const

function text(value: string) {
  return value
}

export function registerTools(ctx: any): void {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_register_domain',
    description:
      '注册或更新一个领域：领域是工作区内的知识所有权单元（根路径 / 归属 / 写权 / 驱动方式）。'
      + '注册后会自动重建 `.dsh/memory/index.md`。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '领域 id，工作区内唯一，如 inference / nas' },
        owner: { type: 'string', description: '负责这个领域的人' },
        roots: {
          type: 'array',
          items: { type: 'string' },
          description: '领域根路径（工作区相对），如 docs/inference',
        },
        writeScopes: {
          type: 'array',
          items: { type: 'string' },
          description: '可写的路径前缀（工作区相对）；省略时等于 roots',
        },
        driveMode: {
          type: 'string',
          enum: [...DRIVE_MODES],
          description: '驱动方式：session（人发起）/ schedule（定时）/ event（事件）',
        },
      },
      required: ['id', 'owner', 'roots'],
    },
    output: { schema: { type: 'string' }, render: (_args: any, value: any) => text(String(value)) },
    async execute(args: any, exec: any) {
      const ws = workspaceOf(exec)
      const domains = await readDomains(ws)
      const record: DomainRecord = {
        id: args.id,
        owner: args.owner,
        roots: args.roots,
        writeScopes: Array.isArray(args.writeScopes) ? args.writeScopes : args.roots,
        driveMode: DRIVE_MODES.includes(args.driveMode) ? args.driveMode : 'session',
      }
      const existing = domains.findIndex(domain => domain.id === record.id)
      if (existing >= 0) domains[existing] = record
      else domains.push(record)
      await writeDomains(ws, domains)
      await rebuildIndex(ws, domains)
      return `已注册领域 ${record.id}（当前 ${domains.length} 个领域）`
    },
  }), { name: 'dsh-evergreen: register domain' }))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_domains',
    description: '列出当前工作区已注册的领域。',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args: any, value: any) => text(String(value)) },
    async execute(_args: any, exec: any) {
      const ws = workspaceOf(exec)
      const domains = await readDomains(ws)
      if (domains.length === 0) return '当前工作区还没有注册领域。'
      return domains
        .map(d => `- ${d.id}（owner: ${d.owner}）roots: ${d.roots.join(', ')}；写权: ${d.writeScopes.join(', ')}`)
        .join('\n')
    },
  }), { name: 'dsh-evergreen: list domains' }))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_index',
    description: '重建 `.dsh/memory/index.md`：按领域汇总根路径与文档清单。',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args: any, value: any) => text(String(value)) },
    async execute(_args: any, exec: any) {
      const ws = workspaceOf(exec)
      const domains = await readDomains(ws)
      const md = await rebuildIndex(ws, domains)
      return `索引已重建（${domains.length} 个领域，${md.length} 字符）`
    },
  }), { name: 'dsh-evergreen: rebuild index' }))
}
