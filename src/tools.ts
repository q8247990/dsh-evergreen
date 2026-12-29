/** Model-facing tools: areas, index, proposals, history, dreams, teams. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  ACTIVATION_FILE,
  PARKED_OVERLAY,
  parkOverlay,
  readActivation,
  restoreOverlay,
  toggleDreamTask,
  writeActivation,
} from './activate.js'
import { createGatedTools } from './gated.js'
import { registerDreamTool } from './dream.js'
import { appendHistoryNote } from './history.js'
import { formatNearby } from './nearby.js'
import { displayPath, isInside, memoryDir } from './paths.js'
import { applyProposal, listProposals, proposalsDir, readProposal } from './proposals.js'
import { overlayNote, rebuildIndex } from './index-gen.js'
import { mergeDomains, openDomain, removeDomain, renameDomain, splitDomain } from './lifecycle.js'
import { domainForPath, readDomains } from './store.js'
import { registerTeamsTool } from './teams.js'
import { stateRootOf, workingDirectoryOf } from './workspace.js'

/** Workspace-relative, normalized path, or undefined when it escapes the workspace. */
function normalizeRel(ws: string, base: string, input: string): string | undefined {
  const abs = path.resolve(base, input)
  if (!isInside(ws, abs) || abs === path.resolve(ws)) return undefined
  return displayPath(ws, abs)
}

function text(value: string) {
  return [{ type: 'text' as const, text: value }]
}

/** A name is the semantic handle: require something a model could match on. */
function cleanName(value: string): string | undefined {
  const name = value.trim()
  if (name.length === 0 || name.length > 80) return undefined
  if (/[\u0000-\u001f]/.test(name)) return undefined
  return name
}

/** How many Markdown files the registered areas actually hold. Read-only, bounded. */
async function countAreaDocs(ws: string, domains: { paths: string[] }[]): Promise<number> {
  const seen = new Set<string>()
  const walk = async (abs: string, depth: number): Promise<void> => {
    if (seen.size >= 500 || depth > 4) return
    let stat
    try {
      stat = await fs.stat(abs)
    } catch {
      return
    }
    if (stat.isFile()) {
      if (abs.endsWith('.md')) seen.add(displayPath(ws, abs))
      return
    }
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      await walk(path.join(abs, entry.name), depth + 1)
    }
  }
  for (const domain of domains) for (const area of domain.paths) await walk(path.resolve(ws, area), 0)
  return seen.size
}

/** Whether this workspace has a dream task on record — and one honest line about it. */
async function dreamTaskNote(ctx: Context, ws: string): Promise<{ armed: boolean; note: string }> {
  let taskId: string | undefined
  try {
    const raw = JSON.parse(await fs.readFile(path.join(memoryDir(ws), 'dream.json'), 'utf8')) as { taskId?: string }
    if (typeof raw?.taskId === 'string' && raw.taskId.length > 0) taskId = raw.taskId
    else return { armed: true, note: '已排（旧记录里没留任务 id）' }
  } catch {
    return { armed: false, note: '未排' }
  }

  // The task id lives in the repository, the task itself lives in this Host's Schedule store.
  // Do not report "armed" after a clone, a move, or a reinstall when the task is not there.
  let schedule: any
  try {
    schedule = (ctx as any).get?.('schedule')
  } catch {
    schedule = undefined
  }
  if (!schedule || typeof schedule.view !== 'function') {
    return { armed: true, note: '已排（当前 Host 没有 Schedule 服务，无法核对）' }
  }
  try {
    const viewed = await schedule.view({ id: taskId })
    if (viewed && typeof viewed === 'object' && 'code' in viewed) {
      return {
        armed: false,
        note: `记录里的整理任务已不在（${String((viewed as { code?: unknown }).code)}）；要恢复请重新调用 evergreen_dream`,
      }
    }
    return { armed: true, note: '已排（本工作区就这一条：活动触发 + 兜底周期）' }
  } catch {
    return { armed: true, note: '已排（当前无法核对任务）' }
  }
}

/** What the two resident tools say about a workspace. Never writes anything. */
async function describeScope(ctx: Context, ws: string): Promise<string> {
  const record = readActivation(ws)
  const domains = await readDomains(ws)
  const pending = (await listProposals(ws)).filter(item => item.status === 'pending').length
  const areaNote = domains.length > 0
    ? `领域 ${String(domains.length)} 个，登记到 ${String(await countAreaDocs(ws, domains))} 篇 Markdown。`
    : '还没有任何领域——知识没有能落的地方。'
  const pendingNote = pending > 0 ? `待审提案 ${String(pending)} 条（evergreen_proposals）。` : ''

  if (record?.enabled === false) {
    const dream = await dreamTaskNote(ctx, ws)
    const parkedLine = await fs.stat(path.join(memoryDir(ws), PARKED_OVERLAY))
      .then(() => `生成的 AGENTS.local.md 收在 .dsh-evergreen/${PARKED_OVERLAY}，接回来会自动放回。`)
      .catch(() => '')
    return [
      `本工作区已停用（${record.at || '时间未记录'}${record.note ? `：${record.note}` : ''}）。`,
      `知识一个都没动：${areaNote}${pendingNote}`,
      ...(parkedLine.length > 0 ? [parkedLine] : []),
      `整理任务：${dream.armed ? '已暂停，接回来会自动恢复。' : dream.note}`,
      '要接回来说一句：「这个项目接回来」。',
    ].join('\n')
  }

  if (record?.enabled === true) {
    const dream = await dreamTaskNote(ctx, ws)
    return [
      `本工作区已接入${record.note ? `（${record.note}）` : ''}。`,
      areaNote + pendingNote,
      `整理任务：${dream.note}。`,
      '看完整列表用 evergreen_domains；想停掉说一句：「这个项目别再记了」。',
    ].join('\n')
  }

  if (domains.length > 0) {
    return [
      '本工作区还没接入，但这里已经有这个插件的知识：',
      `${areaNote}${pendingNote}`,
      '（多半是整个文件夹拷过来的，或者只提交了知识、没提交接入标记。）',
      '要接着用就说一句：「给这个项目开一份项目记忆」；不想用就不动它——这些本来就是普通 Markdown。',
    ].join('\n')
  }

  return [
    '本工作区还没接入：这里没有工具生效，不落盘，也不拦任何写入。',
    '要接入就说一句：「给这个项目开一份项目记忆」。',
    '接入之后：知识按主题登记成 Markdown，AI 写到没登记的地方先给你审阅，改动自动留一行时间线，'
      + '重复和过时的自己收拾；停用不删任何东西。',
  ].join('\n')
}

/** Register the two resident tools, then everything that exists only in an activated workspace. */
export function registerTools(ctx: Context): void {
  const gated = createGatedTools(ctx)

  // An unactivated workspace sees these two and nothing else. That is what makes
  // 「给这个项目开一份项目记忆」 sayable somewhere where nothing else is registered.
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_status',
    description:
      '只读：本工作区与 dsh-evergreen 的关系——还没接入 / 已接入（几个领域、几篇文档、几条待审提案、整理任务排了没有）'
      + ' / 已停用（带原因）。用来回答「这个项目里的记忆现在是什么状态」，并告诉你下一步该说什么。不写任何东西。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(_args, exec) {
      return describeScope(ctx, stateRootOf(ctx, exec))
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'evergreen_activate',
    description:
      '接入或停用本工作区：写 .dsh-evergreen/activation.json，这是生效范围的唯一事实源，跟着仓库走，不在任何配置里。'
      + 'enabled=true 之后这个工作区的每条会话都带上全部领域工具与提示，并把停用期间收走的 AGENTS.local.md 放回、'
      + '恢复整理任务、照注册表重建清单。enabled=false 只剩 evergreen_status 和这个工具：不拦写入、不留时间线、'
      + '不给提示，知识文件一个都不动，可以带一句给人看的原因（note）。'
      + '用户说「给这个项目开一份项目记忆」就是 true，说「这个项目别再记了」就是 false。',
    parameters: {
      enabled: { type: 'boolean', required: true, description: 'true = 接入本工作区；false = 停用（所有文件保留）' },
      note: { type: 'string', description: '给人看的一句话，通常是停用的原因，如「第三方仓库，别写脏」' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = stateRootOf(ctx, exec)
      const wasEnabled = readActivation(ws)?.enabled === true
      let record, landed
      try {
        ;({ record, landed } = await writeActivation(ws, args.enabled, args.note))
      } catch (error) {
        return `没能写入 .dsh-evergreen/${ACTIVATION_FILE}：${(error as Error).message}。`
          + '范围只记在这里，不放别处——这里写不了文件的工作区，也没法记知识。'
      }

      if (!landed) {
        return '这个工作区里本来就没有这个插件的任何东西，所以没有要停的：也没写任何文件。'
          + '想开始记的时候说一句：「给这个项目开一份项目记忆」。'
      }
      // The activation state is the gate's only input: every live Agent re-earns or loses the tools now.
      gated.revalidate()
      const lines: string[] = []
      if (args.enabled) {
        lines.push(wasEnabled
          ? `这个工作区本来就是接入状态，只更新了记录（${record.at}）。`
          : `已接入本工作区：.dsh-evergreen/${ACTIVATION_FILE} = enabled:true（${record.at}）。`)
        const restored = await restoreOverlay(ws)
        if (restored) lines.push(restored)
        const domains = await readDomains(ws)
        if (domains.length === 0) {
          lines.push('现在还没有领域。下一句就说这个，例如：'
            + '「把 RUNBOOK.md 这块部署流程开成一个领域，叫「部署手册」」。')
        } else {
          const { docCount, overlay } = await rebuildIndex(ws, domains)
          lines.push(`领域 ${String(domains.length)} 个、${String(docCount)} 篇文档都在，清单也重新生成了。`
            + `${overlayNote(overlay)}`)
        }
        const dream = await toggleDreamTask(ws, true)
        if (dream) lines.push(dream)
        lines.push('不想用了随时说一句：「这个项目别再记了」。')
        return lines.join('\n')
      }

      lines.push(`已停用本工作区：.dsh-evergreen/${ACTIVATION_FILE} = enabled:false（${record.at}）。`)
      lines.push('这里只剩 evergreen_status 和 evergreen_activate：不拦写入、不留时间线、不给提示。')
      lines.push(await parkOverlay(ws))
      const dream = await toggleDreamTask(ws, false)
      if (dream) lines.push(dream)
      const domains = await readDomains(ws)
      if (domains.length > 0) {
        lines.push(`领域 ${String(domains.length)} 个和全部文档原样留在 .dsh-evergreen/，一句「这个项目接回来」就恢复。`)
      }
      return lines.join('\n')
    },
  })))

  // Everything below exists only where the workspace was activated: an unactivated view
  // costs no prompt tokens, and the gate, hints, and history stay inert there too.
  gated.register(defineTool({
    name: 'evergreen_open_domain',
    description:
      '开一个领域，或把路径并进已有领域。领域是「自然语言名字 + 一组路径」：没有 owner、没有 id。'
      + '新布局约定：domain docs 放在 `.dsh-evergreen/docs/` 下；已存在的旧路径仍可用。'
      + '名字是之后检索和合并的依据，请用能说明这块知识的话（如「存储与访问」）。'
      + '路径已被覆盖时会直接复用，不会重复开；新开时会列出相近领域供参考。',
    parameters: {
      name: {
        type: 'string',
        required: true,
        description: '领域名字（自然语言，工作区内唯一），如 "存储与访问" 或 "模型服务"',
      },
      paths: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '要覆盖的路径（相对当前工作目录或绝对路径，必须位于工作区内），文件或目录均可；新文档建议放在 .dsh-evergreen/docs/ 下',
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = stateRootOf(ctx, exec)
      const name = cleanName(args.name)
      if (!name) return '领域名字不能为空、不能超过 80 字符、不能含控制字符。'
      const paths: string[] = []
      for (const input of args.paths) {
        const rel = normalizeRel(ws, workingDirectoryOf(ctx, exec), input)
        if (!rel) return `路径必须位于工作区内且不能是工作区根：${input}`
        if (!paths.includes(rel)) paths.push(rel)
      }
      if (paths.length === 0) return '至少需要一个路径。'

      const result = await openDomain(ws, name, paths)
      if (!result.created) {
        if (result.domain) {
          return `已把 ${paths.join(', ')} 并入领域「${result.domain.name}」；文档数 ${result.docCount}。`
            + overlayNote(result.overlay)
        }
        const covered = (result.coveredBy ?? []).map(item => `「${item}」`).join('、')
        return (covered.length > 0
          ? `这些路径已由 ${covered} 覆盖，未新开（你给的名字「${name}」未使用）。`
          : '这些路径已被现有领域覆盖，未新开。') + overlayNote(result.overlay)
      }
      const nearby = formatNearby(result.nearby)
      return `已开领域「${name}」：${result.domain!.paths.join(', ')}；文档数 ${result.docCount}。`
        + (nearby.length > 0 ? `\n相近领域：${nearby}——若其实属于它们，用 evergreen_merge_domains 合并。` : '')
        + overlayNote(result.overlay)
    },
  }))

  gated.register(defineTool({
    name: 'evergreen_domains',
    description: '列出当前工作区已开的所有领域：名字 + 覆盖的路径。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const ws = stateRootOf(ctx, exec)
      const domains = await readDomains(ws)
      if (domains.length === 0) return `工作区 ${ws} 还没有领域（evergreen_open_domain）；新文档放在 .dsh-evergreen/docs/ 下。`
      const lines = domains.map(domain => `- 「${domain.name}」：${domain.paths.join('、')}`)
      return `${domains.length} 个领域\n${lines.join('\n')}\n\n文档根：.dsh-evergreen/docs（新文档建议放这里；旧路径保持原样）`
    },
  }))

  gated.register(defineTool({
    name: 'evergreen_merge_domains',
    description:
      '把一个或多个领域合并进目标领域：路径取并集，历史追加进目标后归档，重建清单。'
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
      const ws = stateRootOf(ctx, exec)
      if (args.from.includes(args.into)) return 'from 不能包含 into。'
      const result = await mergeDomains(ws, args.into, args.from)
      if (!result.ok || !result.record) return `合并失败：${result.error}`
      const archived = (result.archivedHistory ?? []).map(file => displayPath(ws, file)).join('、')
      return `已把 ${result.merged?.map(name => `「${name}」`).join('、')} 并进「${result.record.name}」：`
        + `${result.record.paths.join(', ')}；文档数 ${result.docCount}。`
        + (archived.length > 0 ? `历史已归档：${archived}。` : '')
        + overlayNote(result.overlay)
    },
  }))

  gated.register(defineTool({
    name: 'evergreen_split_domain',
    description:
      '把一个领域拆成多个：每个旧路径必须且只能分给一个部分；每个部分还可以顺带并入'
      + '同目录的新文档路径。插件只改注册表，不搬移、不改写文档——先把内容按主题写成'
      + '独立文档并让原文档缩成目录/指针，再拆注册表。',
    parameters: {
      name: { type: 'string', required: true, description: '要拆的领域名字' },
      parts: {
        type: 'array',
        required: true,
        description: '至少两个部分；每个旧路径必须且只能出现在一个部分里',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            name: { type: 'string', required: true, description: '新领域名字（可以沿用原名字）' },
            paths: {
              type: 'array',
              required: true,
              items: { type: 'string' },
              description: '该部分覆盖的路径（旧路径或同目录的新文档）',
            },
          },
        },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = stateRootOf(ctx, exec)
      const result = await splitDomain(ws, args.name, args.parts)
      if (!result.ok || !result.parts) return `拆分失败：${result.error}`
      const archived = result.archivedHistory ? displayPath(ws, result.archivedHistory) : ''
      const parts = result.parts.map(part => `「${part.name}」（${part.paths.join('、')}）`).join('、')
      return `已把领域「${args.name}」拆成 ${result.parts.length} 个：${parts}；`
        + `文档数 ${result.docCount}。`
        + (archived.length > 0 ? `原历史归档在 ${archived}。` : '')
        + overlayNote(result.overlay)
    },
  }))

  gated.register(defineTool({
    name: 'evergreen_rename_domain',
    description: '重命名领域：注册表与历史文件一起改名，覆盖的路径不变。',
    parameters: {
      from: { type: 'string', required: true, description: '当前领域名字' },
      to: { type: 'string', required: true, description: '新名字（必须未被占用）' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = stateRootOf(ctx, exec)
      const to = cleanName(args.to)
      if (!to) return '新名字不能为空、不能超过 80 字符、不能含控制字符。'
      const result = await renameDomain(ws, args.from, to)
      if (!result.ok || !result.record) return `重命名失败：${result.error}`
      const archived = result.archivedHistory ? displayPath(ws, result.archivedHistory) : ''
      return `已把领域「${args.from}」重命名为「${result.record.name}」；文档数 ${result.docCount}。`
        + (archived ? `旧历史归档在 ${archived}。` : '')
        + overlayNote(result.overlay)
    },
  }))

  gated.register(defineTool({
    name: 'evergreen_remove_domain',
    description:
      '从注册表移除一个领域：文档原地保留（不再被该领域覆盖），历史移入 archive。'
      + '只在领域确实废弃或已合并后使用。',
    parameters: {
      name: { type: 'string', required: true, description: '要移除的领域名字' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = stateRootOf(ctx, exec)
      const result = await removeDomain(ws, args.name)
      if (!result.ok || !result.record) return `移除失败：${result.error}`
      const archived = result.archivedHistory ? displayPath(ws, result.archivedHistory) : ''
      return `已移除领域「${args.name}」；文档保留在原路径，文档数 ${result.docCount}。`
        + (archived ? `历史归档在 ${archived}。` : '')
        + overlayNote(result.overlay)
    },
  }))

  gated.register(defineTool({
    name: 'evergreen_index',
    description: '重建 AGENTS.local.md：按领域汇总覆盖路径与文档数，交给 DSH 自动注入。不再生成 index.md。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const ws = stateRootOf(ctx, exec)
      const domains = await readDomains(ws)
      const index = await rebuildIndex(ws, domains)
      const overlay = index.overlay
      const status = overlay.status === 'written'
        ? 'AGENTS.local.md 已同步（DSH 会自动注入）。'
        : overlay.status === 'unchanged'
          ? 'AGENTS.local.md 无变化。'
          : overlay.status === 'removed'
            ? '已删除生成的 AGENTS.local.md（当前没有领域）。'
            : overlay.status === 'skipped'
              ? `AGENTS.local.md 未更新：${overlay.reason}`
              : 'AGENTS.local.md 未生成（当前没有领域）。'
      return `清单已重建：${domains.length} 个领域、${index.docCount} 篇文档 → AGENTS.local.md；${status}`
    },
  }))

  gated.register(defineTool({
    name: 'evergreen_proposals',
    description: '列出写入提案：没有被任何领域覆盖、或落在指令层的写入会先存成提案。',
    parameters: {
      status: { type: 'string', enum: ['pending', 'applied', 'all'], description: '默认 pending' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const ws = stateRootOf(ctx, exec)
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
  }))

  gated.register(defineTool({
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
      const ws = stateRootOf(ctx, exec)
      const domains = await readDomains(ws)
      const record = await readProposal(ws, args.id)
      if (!record) return `没有提案 ${args.id}（见 ${displayPath(ws, proposalsDir(ws))}）`
      const abs = path.resolve(ws, record.target)
      const covered = domainForPath(domains, ws, abs) !== undefined
      if (!covered && args.force !== true) {
        return `目标 ${record.target} 仍未被任何领域覆盖；确认要落盘请用 force: true，或先 evergreen_open_domain。`
      }
      const result = await applyProposal(ws, args.id)
      return result.ok ? `已应用 ${args.id} → ${result.target}` : `应用失败：${result.error}`
    },
  }))

  gated.register(defineTool({
    name: 'evergreen_history',
    description: '给某个领域的只追加历史写一条说明（为什么改、旧值是什么）。',
    parameters: {
      domain: { type: 'string', required: true, description: '领域名字' },
      note: { type: 'string', required: true, description: '一句话说明，如「模型服务切到 512K 上下文」' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => text(value) },
    async execute(args, exec) {
      const ws = stateRootOf(ctx, exec)
      const domains = await readDomains(ws)
      if (!domains.some(domain => domain.name === args.domain)) return `没有领域「${args.domain}」`
      await appendHistoryNote(ws, args.domain, args.note)
      return `已记录到领域「${args.domain}」的历史`
    },
  }))

  ctx.inject(['schedule'], (scoped) => registerDreamTool(scoped, gated))
  ctx.inject(['agentTeams'], (scoped) => registerTeamsTool(scoped, gated))

  gated.mount()
}
