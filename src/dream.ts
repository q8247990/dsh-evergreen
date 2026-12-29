/**
 * Dream: one dedicated Session per workspace, woken only when there is something to consolidate.
 *
 * Two mechanisms, one Session. A standing task is the heartbeat and the fallback drift check; the write gate is the
 * detector, and when it sees knowledge actually land it pre-empts the heartbeat with `schedule.run(id)`, which
 * delivers once **without consuming or moving the occurrence** and refuses while a run is in flight. So the workspace
 * keeps exactly one dream task and exactly one dream Session — the failure mode to avoid here is a wake per run.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-schedule'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { setDreamToggle } from './activate.js'
import type { GatedToolRegistry } from './gated.js'
import { isWorkspaceEnabled } from './enabled.js'
import { writeIntentOf } from './gate.js'
import { DREAMS_FILE, dreamDue, formatDreamDue, formatWorkList } from './dream-due.js'
import { beginDreamRun, finishDreamRun, recentPending } from './ledger.js'
import { memoryDir } from './paths.js'
import { atomicWrite } from './store.js'
import {
  ensureWorkspaceMembership,
  isLocalExecution,
  stateRootOf,
  workingDirectoryOf,
  workspaceIdOf,
} from './workspace.js'

const DREAM_FILE = 'dream.json'

/** Task name, and therefore the dream Session name: one short word, never a per-run variant. */
const DREAM_TITLE = '梦'

/** Defaults for every field of the record, so a file written by an older release still loads. */
const DEFAULTS = {
  /** The standing task is only the fallback now: activity pre-empts it, so it need not be frequent. */
  everyHours: 168,
  deep: false,
  /** How long to let a burst of writes settle before waking the dream for it. */
  quietMinutes: 30,
  events: true,
} as const

/** Never wake a workspace's dream from activity more often than this. */
const MIN_EVENT_GAP_MS = 6 * 60 * 60 * 1000

interface DreamRecord {
  version?: 1
  taskId: string
  everyHours: number
  deep: boolean
  title: string
  /** Minutes of write-quiet before an activity-triggered wake. */
  quietMinutes: number
  /** False keeps the old behaviour: only the standing schedule ever wakes the dream. */
  events: boolean
  /** The single dedicated dream Session, once the Host has named one to us. */
  sessionId?: string
  /** Epoch ms of the last activity-triggered wake. Durable so the gap survives a restart; only this path writes it. */
  lastEventWakeAt?: number
}

/** Delivery destination as the Host reports it; only the fields we branch on. */
interface DreamTarget {
  kind?: string
  sessionId?: string
  create?: {
    cwd?: string
    workspaceId?: string
  }
}

/** What one Host task looks like to this module. */
interface DreamTaskView {
  id: string
  updatedAt?: string
  status?: string
  scheduledAt?: string
  executionActive?: boolean
  target?: DreamTarget
}

/** The minimal Schedule service surface the dream needs (easy to stub in tests). */
export interface DreamSchedule {
  view(request: { id: never }): Promise<DreamTaskView | { code: string }>
  edit(request: {
    id: never
    action: 'update'
    /** Only the fields to change. `active: false` pauses a task, `true` resumes it. */
    patch: { title?: string; prompt?: string; timing?: unknown; target?: unknown; active?: boolean }
    expectedUpdatedAt: string | null
  }): Promise<{ id: string } | { code: string }>
  create(request: {
    title: string
    prompt: string
    timing: unknown
    target: unknown
  }, actorSessionId?: never, signal?: AbortSignal): Promise<{ id: string }>
  /** Deliver once without consuming the occurrence; refuses while an execution already owns the slot. */
  run(request: { id: never }, signal?: AbortSignal): Promise<unknown>
}

export interface DreamOptions {
  everyHours: number
  deep: boolean
  title: string
  quietMinutes: number
  events: boolean
}

/** The full options of a call, with defaults applied. */
export function dreamOptions(args: {
  everyHours?: number
  deep?: boolean
  title?: string
  quietMinutes?: number
  events?: boolean
}): DreamOptions {
  return {
    everyHours: Math.max(1, args.everyHours ?? DEFAULTS.everyHours),
    deep: args.deep === true,
    title: args.title?.trim() || DREAM_TITLE,
    quietMinutes: Math.max(1, args.quietMinutes ?? DEFAULTS.quietMinutes),
    events: args.events !== false,
  }
}

/**
 * The instruction every dream run receives; self-contained, bounded, and aware that it keeps one Session.
 *
 * It deliberately does not embed the domain list: the delivered text is what the task stored, so a baked list is a
 * map of weeks ago. The run reads the registry instead — that is step 1.
 */
export function dreamPrompt(ws: string, deep: boolean): string {
  const budget = deep
    ? '≤15 分钟、≤200 条目（深睡）'
    : '≤3 分钟、≤50 条目（浅睡）'
  return [
    `你是 dsh-evergreen 的梦 session（${deep ? '深睡' : '浅睡'}）。工作区：${ws}`,
    '',
    '这条会话是本工作区唯一的梦会话，以后每次周期都在这条里继续：不要复述上一次梦的过程，直接开始本次整理。',
    '',
    '第 0 步：调用 evergreen_dream_check，phase 传 "start"。它说「不用整理」时，只把它的判定原样回一行就结束——'
      + '不要调用其它工具、不要写 dreams.md（不写报告才不会把下一次该醒的时机也一起免掉）。',
    '',
    '它随后给出的「本轮工作清单」就是这次要看的全部范围：清单来自 DSH 的 workspace-changes 记录，'
      + '写明哪些知识文件在上次整理之后变了、以及改动摘录。只读清单里的文件，不要遍历全库；'
      + '没有摘录的就读文件本身（文件就是现状）。',
    '',
    '确认该整理之后，只做整理：不新增事实、不写业务代码、不做无关探索。步骤：',
    '1. 调用 evergreen_domains 看领域、调用 evergreen_index 重建并读取 AGENTS.local.md 清单。',
    '2. 合并：重叠、重复、只剩一两个文件且主题相同的领域，用 evergreen_merge_domains 合并；'
      + '名字说不清的 evergreen_rename_domain；确实废弃的 evergreen_remove_domain。',
    '3. 拆分：一个领域覆盖互不相关的主题、或单篇领域文档已经过大/混杂时，按主题写成独立文档'
      + '（先把新文档路径并进该领域，写完把原文档缩成目录/指针），再用 evergreen_split_domain '
      + '把注册表拆开。合并和拆分同等重要，不要只合不拆；一次最多拆一个领域。',
    '4. 读 .dsh-evergreen/history/ 的新增行，核对领域文档写的是现状：重复的合并，'
      + '过时的条目移到 .dsh-evergreen/archive/（保留，不删除）。',
    '5. 再调用一次 evergreen_index 重建清单。',
    '6. 覆盖写 .dsh-evergreen/dreams.md：本次合并/拆分了哪些领域、修剪了什么、遗留提案、下一步关注。'
      + '只保留最新，不要读旧梦报。开头一行写触发方式（活动触发或定期兜底）和 evergreen_dream_check 的判定。',
    '7. 写完报告后调用 evergreen_dream_check，phase 传 "end"，记录本轮结束（插件也会在看到 dreams.md 被写时替你记）。',
    '',
    `预算：${budget}；超预算立即停止，并在 dreams.md 里说明停在哪一步。`,
    '纪律：只整理已有事实；归档不删除；不修改 AGENTS.md 或 AGENTS.local.md'
      + '（前者只出提案，后者由插件生成）；不遍历全库；拆分只动明显混杂的领域；'
      + '不在这条会话里做整理之外的本职工作。',
  ].join('\n')
}

/** Read the workspace's dream record, filling in whatever an older release did not write. */
async function readDream(ws: string): Promise<DreamRecord | undefined> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(memoryDir(ws), DREAM_FILE), 'utf8')) as Partial<DreamRecord>
    if (typeof raw?.taskId !== 'string' || raw.taskId.length === 0) return undefined
    return {
      version: 1,
      taskId: raw.taskId,
      title: typeof raw.title === 'string' && raw.title.trim().length > 0 ? raw.title : DREAM_TITLE,
      everyHours: typeof raw.everyHours === 'number' ? raw.everyHours : DEFAULTS.everyHours,
      deep: raw.deep === true,
      quietMinutes: typeof raw.quietMinutes === 'number' ? Math.max(1, raw.quietMinutes) : DEFAULTS.quietMinutes,
      events: raw.events !== false,
      ...(typeof raw.lastEventWakeAt === 'number' ? { lastEventWakeAt: raw.lastEventWakeAt } : {}),
      ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Create the dream task, or update the one already recorded for this workspace.
 *
 * Idempotent on two axes: repeated calls keep a single task id, and a task that already owns a dream Session keeps
 * that Session. The destination is `{kind:'new_once'}`, which the Host names with the task title and reuses for every
 * later delivery — the one thing that must not happen is a new Session per run. The only destination we replace is a
 * legacy `{kind:'new'}` task: that is what created a Session per run. A destination we cannot see is left untouched.
 */
export async function upsertDream(
  schedule: DreamSchedule,
  ws: string,
  actorSessionId: string,
  options: DreamOptions,
  signal?: AbortSignal,
  workspaceId?: string,
): Promise<{ taskId: string; created: boolean; sessionId?: string }> {
  const prompt = dreamPrompt(ws, options.deep)
  const timing = { kind: 'every' as const, every_seconds: options.everyHours * 3600 }
  const dedicated = workspaceId === undefined
    ? { kind: 'new_once' as const, create: { cwd: ws } }
    : { kind: 'new_once' as const, create: { workspaceId } }
  const previous = await readDream(ws)
  if (previous) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const viewed = await schedule.view({ id: previous.taskId as never })
      if ('code' in viewed) break
      // Only a `session` destination means the dream Session actually exists; `new_once` is still just reserved.
      const pinned = viewed.target?.kind === 'session' ? viewed.target.sessionId : undefined
      // DSH 0.4 names a workspace by id. A task created by an older release may still carry a
      // legacy `cwd`, which would create an ungrouped Session; rewrite the not-yet-delivered
      // destination before it does. A target that is already a pinned Session is left alone.
      const wrongWorkspace = workspaceId !== undefined
        && viewed.target?.kind === 'new_once'
        && viewed.target.create?.workspaceId !== workspaceId
      const edited = await schedule.edit({
        id: viewed.id as never,
        action: 'update',
        // Omitting `target` keeps the destination, so the Session one run created is the one the next run uses.
        patch: viewed.target?.kind === 'new' || wrongWorkspace
          ? { title: options.title, prompt, timing, target: dedicated }
          : { title: options.title, prompt, timing },
        expectedUpdatedAt: viewed.updatedAt ?? null,
      })
      if (!('code' in edited)) {
        await record(ws, { ...options, taskId: String(viewed.id), ...(pinned === undefined ? {} : { sessionId: pinned }) })
        return { taskId: String(viewed.id), created: false, ...(pinned === undefined ? {} : { sessionId: pinned }) }
      }
      if (edited.code !== 'schedule_conflict') break
      if (attempt === 1) throw new Error('梦任务正在被并发修改，未更新；请稍后重试')
    }
  }
  const created = await schedule.create(
    { title: options.title, prompt, timing, target: dedicated },
    actorSessionId as never,
    signal,
  )
  await record(ws, { ...options, taskId: String(created.id) })
  return { taskId: String(created.id), created: true }
}

async function record(ws: string, record: DreamRecord): Promise<void> {
  await atomicWrite(
    path.join(memoryDir(ws), DREAM_FILE),
    `${JSON.stringify({ version: 1, ...record }, null, 2)}\n`,
  )
}

/**
 * Pause or resume this workspace's tidy-up task, so "deactivated" really means nothing wakes.
 *
 * A workspace with no task on record is a no-op — deactivating must not invent one, and
 * reactivating must not resurrect a task the person deleted.
 */
export async function setDreamTaskActive(ctx: Context, ws: string, active: boolean): Promise<string> {
  const existing = await readDream(ws)
  if (!existing) return active ? '没有排着的整理任务，没什么要恢复。' : '这个工作区没排整理任务，无需暂停。'
  // Reached only through the toggle registered from inside `ctx.inject(['schedule'])`, so the
  // service is there; anything thrown is reported by the caller as "left as it was".
  const schedule = ctx.schedule as unknown as DreamSchedule
  const wanted = active ? 'active' : 'paused'
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const viewed = await schedule.view({ id: existing.taskId as never })
    if ('code' in viewed) return `那条整理任务已经不在了（${viewed.code}），不动它。`
    if (viewed.status === wanted) {
      return active ? '整理任务本来就没停，继续按原排程走。' : '整理任务已经是暂停状态。'
    }
    if (viewed.status === 'ended') return '那条整理任务已经结束了，不重开；要用的话重新调一次 evergreen_dream。'
    const edited = await schedule.edit({
      id: viewed.id as never,
      action: 'update',
      patch: { active },
      expectedUpdatedAt: viewed.updatedAt ?? null,
    })
    if (!('code' in edited)) {
      return active
        ? '整理任务已恢复，回到原来的排程。'
        : '整理任务已暂停：停用期间不会再被叫醒。重新接入时会自动恢复。'
    }
    if (edited.code !== 'schedule_conflict') return `整理任务没能动（${edited.code}），保持原样。`
    if (attempt === 1) return '整理任务正在被并发修改，没能改动；稍后再试一次。'
  }
  return '整理任务没能确认状态，保持原样。'
}

/** Pending quiet-window timers. Nothing else is held in memory: every signal lives in file mtimes. */
const armTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** Drop every pending wake without losing the durable cooldown, so a restart neither forgets nor repeats it. */
export function clearDreamTimers(): void {
  for (const timer of armTimers.values()) clearTimeout(timer)
  armTimers.clear()
}

/**
 * Deliver one activity-triggered run through the standing task, and spend the cooldown it grants us first: the
 * re-check here is what makes a burst that consolidated itself inside the quiet window cost nothing.
 */
export async function wakeDreamForActivity(
  schedule: DreamSchedule,
  ws: string,
  armed: DreamRecord,
): Promise<'woke' | 'idle'> {
  if (!(await dreamDue(ws, { includeFallback: false })).due) return 'idle'
  await record(ws, { ...armed, lastEventWakeAt: Date.now() })
  await schedule.run({ id: armed.taskId as never })
  return 'woke'
}

/** A standing occurrence this soon away will deliver the same work itself: pre-empting it buys nothing. */
async function occurrenceIsImminent(
  schedule: DreamSchedule,
  taskId: string,
  quietMs: number,
): Promise<boolean> {
  const viewed = await schedule.view({ id: taskId as never })
  if ('code' in viewed) return true
  if (viewed.executionActive === true) return true
  return viewed.scheduledAt !== undefined && Date.parse(viewed.scheduledAt) - Date.now() <= quietMs
}

/**
 * Wake the dream for work that just landed: after the quiet window, deliver once through the standing task, leaving
 * its schedule where it was. Re-checks `dreamDue` at fire time, because the whole point of the window is that a run
 * finishing inside it makes the work disappear.
 */
export async function armDreamActivity(
  schedule: DreamSchedule,
  ws: string,
  options: { actorSessionId?: string, now?: number, optimistic?: boolean } = {},
): Promise<'armed' | 'idle' | 'off' | 'quiet' | 'soon' | 'cooldown'> {
  const recordValue = await readDream(ws)
  if (recordValue === undefined || !recordValue.events) return 'off'
  // Best-effort: the dream must not wake itself. `sessionId` is only known once the Host has pinned one, so the
  // real protection is the re-check inside `wakeDreamForActivity` — by fire time the run has written its report.
  if (options.actorSessionId !== undefined && options.actorSessionId === recordValue.sessionId) return 'off'
  if (armTimers.get(ws) !== undefined) return 'quiet'
  const now = options.now ?? Date.now()
  if (recordValue.lastEventWakeAt !== undefined && now - recordValue.lastEventWakeAt < MIN_EVENT_GAP_MS) return 'cooldown'
  const quietMs = recordValue.quietMinutes * 60_000
  // An observed write is itself reason enough to start the quiet window: the change record only learns about it when
  // the turn ends, so asking `dreamDue` here would always say no; the wake re-decides at fire time instead.
  if (options.optimistic !== true && !(await dreamDue(ws, { includeFallback: false, now })).due) return 'idle'
  if (await occurrenceIsImminent(schedule, recordValue.taskId, quietMs)) return 'soon'
  const timer = setTimeout(() => {
    armTimers.delete(ws)
    // A refused or failed pre-emption is not a loss: the standing occurrence still stands, and the next write re-arms.
    void wakeDreamForActivity(schedule, ws, recordValue).catch(() => {})
  }, quietMs)
  timer.unref?.()
  armTimers.set(ws, timer)
  return 'armed'
}

/**
 * Tell the person who just armed the dream what the activity trigger will do, including the pending work it found.
 * Arming itself only ever happens from a successful write, so a backlog with no further writes waits for either the
 * next write or the heartbeat — this says which of the two is in play.
 */
async function describeActivity(ws: string, recordValue: DreamRecord): Promise<string> {
  if (!recordValue.events) return '事件唤醒已关闭：只有周期会叫它。'
  const quiet = `写入静默 ${String(recordValue.quietMinutes)} 分钟`
  if (armTimers.get(ws) !== undefined) return `事件唤醒：已有一次触发在等，${quiet}后叫醒一次（不改变原排程）。`
  const pending = await dreamDue(ws, { includeFallback: false })
  return pending.due
    ? `事件唤醒：已判定有未整理的写入，下一次写入后 ${quiet}会叫醒一次；不再有写入时由兜底心跳接手。`
    : `事件唤醒已开：此后领域内有写入才会提前叫醒（${quiet}），没有写入就不醒。`
}

/** Register `evergreen_dream`, `evergreen_dream_check`, and the activity detector. */
export function registerDreamTool(ctx: Context, gated: GatedToolRegistry): void {
  const schedule = () => ctx.schedule as unknown as DreamSchedule
  // The resident `evergreen_activate` needs to pause and resume this task but has no scope of its
  // own, so the only place that knows how hands itself over here.
  setDreamToggle((target, active) => setDreamTaskActive(ctx, target, active))

  gated.register(defineTool({
    name: 'evergreen_dream',
    description:
      '安排梦周期。一个工作区只有一条梦任务、一条专用会话（首次触发时创建，之后每次都在同一条里继续），'
      + '它整理领域知识、归档过期项、重建 AGENTS.local.md 清单，并覆盖写 .dsh-evergreen/dreams.md。'
      + '这条任务只是兜底心跳：领域内有写入时，插件会在写入静默一会儿后用 run 提前叫醒同一个会话，'
      + '不消耗也不改变原排程。重复调用只更新同一个任务，不会叠加任务、也不会另开新会话。',
    parameters: {
      everyHours: {
        type: 'integer',
        description: '兜底心跳每隔多少小时，默认 168（7 天，最小 1）。有活动时会被提前叫醒，不必靠密集周期保活。',
      },
      deep: {
        type: 'boolean',
        description: 'true = 深睡（≤15 分钟、≤200 条目）；默认浅睡（≤3 分钟、≤50 条目）。',
      },
      title: {
        type: 'string',
        description: '任务名，默认「梦」；那条专用会话与任务同名，所以这里同时是会话名。',
      },
      quietMinutes: {
        type: 'integer',
        description: '活动触发前的写入静默分钟数，默认 30。让一批改动合并成一次整理。',
      },
      events: {
        type: 'boolean',
        description: '默认 true：有写入就提前唤醒。false = 只按 everyHours 跑（想要纯周期就用它）。',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent) return 'evergreen_dream 需要一个会话上下文。'
      const ws = stateRootOf(ctx, exec)
      const workspaceId = await workspaceIdOf(ctx, exec, ws)
      const options = dreamOptions(args)
      try {
        const { taskId, created, sessionId } = await upsertDream(
          schedule(),
          ws,
          agent.session.header.id,
          options,
          exec.signal,
          workspaceId,
        )
        if (workspaceId !== undefined && sessionId !== undefined) {
          await ensureWorkspaceMembership(ctx, workspaceId, sessionId)
        }
        const stored = await readDream(ws)
        // The act of arming is itself an activity signal: a backlog that predates it should not wait a week.
        await armDreamActivity(schedule(), ws, { actorSessionId: agent.session.header.id }).catch(() => {})
        const activity = stored === undefined ? '' : `\n${await describeActivity(ws, stored)}`
        return `梦已${created ? '排程' : '更新'}：${ws} → 任务「${options.title}」`
          + `（兜底每 ${String(options.everyHours)} 小时，${options.deep ? '深睡' : '浅睡'}，`
          + `活动触发${options.events ? '开' : '关'}）；任务 id ${taskId}。`
          + (sessionId === undefined
            ? '会话在第一次触发时建好，名字与任务同名，之后一直在同一条里。'
            : `专用会话 id ${sessionId}。`)
          + activity
      } catch (error) {
        return `梦未排程：${(error as Error).message}。这个 Host 需要能够创建会话（通常只有 Web 宿主可以）。`
      }
    },
  }))

  gated.register(defineTool({
    name: 'evergreen_dream_check',
    description:
      '问一次「现在该不该整理」（phase 默认 ask：只读，不写任何东西）。判断只来自确定性事实：DSH 的 '
      + 'workspace-changes 变更记录里、上次整理之后是否还有知识文件改动（附改动摘录），注册表是否变了，'
      + '以及是否到了定期核对的兜底时间。被唤醒后的第一步调用 phase="start"：若无工作，只回一行并停下；'
      + '若有工作，它记下本次基线并把「本轮工作清单」交给你。写完 dreams.md 后调用 phase="end" 记录结束。',
    parameters: {
      phase: {
        type: 'string',
        enum: ['ask', 'start', 'end'],
        description: 'ask = 只读判断（默认）；start = 梦开始整理时调用：记下基线（标记变更记录的位置）并返回本轮工作清单；end = 写完 dreams.md 后调用：清空待办。',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const ws = stateRootOf(ctx, exec)
      const phase = args.phase ?? 'ask'
      if (phase === 'start') {
        const pending = await recentPending(ws)
        if (pending !== undefined) {
          const result = await dreamDue(ws, { includeFallback: true })
          return `${formatDreamDue(result)}\n${await formatWorkList(ws, pending)}`
        }
        const result = await dreamDue(ws, { includeFallback: true })
        if (!result.due) return `${formatDreamDue(result)}\n本轮不整理：不要调用其它工具、不要写 dreams.md。`
        const sessionId = exec?.agent?.session?.header?.id
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          return 'evergreen_dream_check 需要一个会话上下文。'
        }
        const begun = await beginDreamRun(ws, sessionId)
        return `${formatDreamDue(result)}\n${await formatWorkList(ws, begun.pending)}`
      }
      if (phase === 'end') {
        const finished = await finishDreamRun(ws)
        return finished
          ? '本轮已记录结束：待办清空；之后的新改动会作为下一轮的输入。'
          : '这个工作区还没有梦台账，无需记录结束。'
      }
      const result = await dreamDue(ws, { includeFallback: true })
      const lines = [formatDreamDue(result)]
      if (result.changes.length > 0) lines.push(await formatWorkList(ws, result.changes))
      const stored = await readDream(ws)
      if (stored !== undefined) {
        let missing: string | undefined
        try {
          const viewed = await schedule().view({ id: stored.taskId as never })
          if (viewed && typeof viewed === 'object' && 'code' in viewed) {
            missing = String((viewed as { code?: unknown }).code)
          }
        } catch {
          // The Host may be shutting down or the Schedule service may be unavailable.
        }
        lines.push(missing === undefined
          ? `当前安排：任务「${stored.title}」兜底每 ${String(stored.everyHours)} 小时，`
            + `活动触发${stored.events ? `开（写入静默 ${String(stored.quietMinutes)} 分钟）` : '关'}。`
          : `记录里的整理任务已不在（${missing}）；要恢复请重新调用 evergreen_dream。`)
      } else {
        lines.push('这个工作区还没有排梦；要定期兜底核对就调用 evergreen_dream 排一条。')
      }
      return lines.join('\n')
    },
  }))

  // The detector: a write that succeeded in an opted-in workspace may be worth consolidating. Fire-and-forget —
  // this must never block or fail the write it is watching.
  ctx.effect(() => {
    const stop = ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      if (result.isError) return decision
      const ws = stateRootOf(ctx, exec)
      if (!isLocalExecution(ctx, exec) || !isWorkspaceEnabled(ws)) return decision
      const intent = writeIntentOf(exec.name, exec.arguments)
      if (intent === undefined) return decision
      const base = workingDirectoryOf(ctx, exec)
      const actorSessionId = exec?.agent?.session?.header?.id
      const reportPath = path.join(memoryDir(ws), DREAMS_FILE)
      const wroteReport = intent.targets.some(target => {
        return path.resolve(base, target) === reportPath
      })
      if (wroteReport) {
        // The report is the dream's last step; recording the end here means a model that forgets phase="end" still
        // clears the work list, and an interrupted run does not (its `pending` stays for the retry).
        void finishDreamRun(ws).catch(() => {})
        return decision
      }
      void armDreamActivity(schedule(), ws, { actorSessionId, optimistic: true }).catch(() => {})
      return decision
    })
    return () => {
      stop()
      clearDreamTimers()
    }
  }, 'dsh-evergreen: dream activity trigger')
}
