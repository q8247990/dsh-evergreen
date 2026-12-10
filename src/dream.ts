/** Dream: a periodic fresh session that consolidates the workspace, nothing more. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-schedule'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { memoryDir } from './paths.js'
import { atomicWrite, readDomains } from './store.js'
import type { DomainRecord } from './types.js'

const DREAM_FILE = 'dream.json'

interface DreamRecord {
  taskId: string
  everyHours: number
  deep: boolean
  title: string
}

/** The minimal Schedule service surface the dream needs (easy to stub in tests). */
export interface DreamSchedule {
  view(request: { id: never }): Promise<{ id: string; updatedAt?: string } | { code: string }>
  edit(request: {
    id: never
    action: 'update'
    patch: { title: string; prompt: string; timing: unknown; target: unknown }
    expectedUpdatedAt: string | null
  }): Promise<{ id: string } | { code: string }>
  create(request: {
    title: string
    prompt: string
    timing: unknown
    target: unknown
  }, actorSessionId?: never, signal?: AbortSignal): Promise<{ id: string }>
}

export interface DreamOptions {
  everyHours: number
  deep: boolean
  title: string
}

/** The only instruction the fresh dream session receives; self-contained and bounded. */
export function dreamPrompt(ws: string, domains: DomainRecord[], deep: boolean): string {
  const budget = deep
    ? '≤15 分钟、≤200 条目（深睡）'
    : '≤3 分钟、≤50 条目（浅睡）'
  const domainList = domains.length > 0
    ? domains.map(domain => `「${domain.name}」（${domain.paths.join(', ')}）`).join('；')
    : '（还没有领域，先调用 evergreen_open_domain）'
  return [
    `你是 dsh-evergreen 的梦 session（${deep ? '深睡' : '浅睡'}）。工作区：${ws}`,
    '',
    '这次只做整理：不新增事实、不写业务代码、不做无关探索。步骤：',
    '1. 调用 evergreen_domains 看领域、调用 evergreen_index 重建并读取索引。',
    '2. 归并领域：重叠的、重复的、只剩一两个文件且主题相同的，用 evergreen_merge_domains 合并；'
      + '名字说不清的 evergreen_rename_domain；确实废弃的 evergreen_remove_domain。',
    '3. 读 .dsh/memory/unfiled/（若存在，一事实一文件）与 .dsh/memory/history/ 的新增行。',
    '4. 归并事实：把 unfiled 里仍成立的事实写进对应领域文档（先领域、后指令）。未覆盖的写入会自动转提案，不要绕过。',
    '5. 修剪：超过 7 天或已被取代的条目移动到 .dsh/memory/archive/（保留，不删除）。',
    '6. 再调用一次 evergreen_index 重建索引。',
    '7. 覆盖写 .dsh/memory/dreams.md：本次归并了哪些领域/事实、遗留提案、下一步关注。只保留最新，不要读旧梦报。',
    '',
    `已有领域：${domainList}`,
    `预算：${budget}；超预算立即停止，并在 dreams.md 里说明停在哪一步。`,
    '纪律：只整理已有事实；归档不删除；不修改 AGENTS.md（指令层只出提案）；不遍历全库。',
  ].join('\n')
}

async function readDream(ws: string): Promise<DreamRecord | undefined> {
  try {
    return JSON.parse(await fs.readFile(path.join(memoryDir(ws), DREAM_FILE), 'utf8')) as DreamRecord
  } catch {
    return undefined
  }
}

/**
 * Create the dream task, or update the one already recorded for this workspace.
 * Idempotent: repeated calls keep a single task id.
 */
export async function upsertDream(
  schedule: DreamSchedule,
  ws: string,
  actorSessionId: string,
  options: DreamOptions,
  domains: DomainRecord[],
  signal?: AbortSignal,
): Promise<{ taskId: string; created: boolean }> {
  const prompt = dreamPrompt(ws, domains, options.deep)
  const timing = { kind: 'every' as const, every_seconds: options.everyHours * 3600 }
  const target = { kind: 'new' as const, create: { cwd: ws } }
  const previous = await readDream(ws)
  if (previous) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const viewed = await schedule.view({ id: previous.taskId as never })
      if ('code' in viewed) break
      const edited = await schedule.edit({
        id: viewed.id as never,
        action: 'update',
        patch: { title: options.title, prompt, timing, target },
        expectedUpdatedAt: viewed.updatedAt ?? null,
      })
      if (!('code' in edited)) {
        await record(ws, { ...options, taskId: String(viewed.id) })
        return { taskId: String(viewed.id), created: false }
      }
      if (edited.code !== 'schedule_conflict') break
      if (attempt === 1) throw new Error('梦任务正在被并发修改，未更新；请稍后重试')
    }
  }
  const created = await schedule.create(
    { title: options.title, prompt, timing, target },
    actorSessionId as never,
    signal,
  )
  await record(ws, { ...options, taskId: String(created.id) })
  return { taskId: String(created.id), created: true }
}

async function record(ws: string, record: DreamRecord): Promise<void> {
  await atomicWrite(path.join(memoryDir(ws), DREAM_FILE), `${JSON.stringify(record, null, 2)}\n`)
}

/** Register `evergreen_dream`; only mounted when the Schedule service is present. */
export function registerDreamTool(ctx: Context): void {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_dream',
    description:
      '安排梦周期：每次触发都开一条全新 session，在同一个工作区整理领域知识、归档过期项、'
      + '重建索引，并覆盖写 .dsh/memory/dreams.md。重复调用会更新同一个任务，不会叠加。',
    parameters: {
      everyHours: {
        type: 'integer',
        description: '每隔多少小时跑一次，默认 24（最小 1）。',
      },
      deep: {
        type: 'boolean',
        description: 'true = 深睡（≤15 分钟、≤200 条目）；默认浅睡（≤3 分钟、≤50 条目）。',
      },
      title: {
        type: 'string',
        description: '任务名，默认「梦 · <工作区名>」。',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent) return 'evergreen_dream 需要一个会话上下文。'
      const ws = agent.session.header.cwd ?? process.cwd()
      const domains = await readDomains(ws)
      const everyHours = Math.max(1, args.everyHours ?? 24)
      const options: DreamOptions = {
        everyHours,
        deep: args.deep === true,
        title: args.title?.trim() || `梦 · ${path.basename(ws)}`,
      }
      try {
        const { taskId, created } = await upsertDream(
          ctx.schedule as unknown as DreamSchedule,
          ws,
          agent.session.header.id,
          options,
          domains,
          exec.signal,
        )
        return `梦已${created ? '排程' : '更新'}：${options.title}（每 ${everyHours} 小时，`
          + `${options.deep ? '深睡' : '浅睡'}）；任务 id ${taskId}。`
      } catch (error) {
        return `梦未排程：${(error as Error).message}。这个 Host 需要能够创建会话（通常只有 Web 宿主可以）。`
      }
    },
  })))
}
