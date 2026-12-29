# dsh-evergreen

**Keep every session in one workspace on the same page.**

> **Two documents, two readers.** What a user reads inside DSH (**Plugins → Discover →
> Evergreen**) is [MARKET.md](MARKET.md) / [MARKET.zh.md](MARKET.zh.md) — outcome-first, no
> internals. This README is for people reading the source: contracts, mechanisms, limits, and
> what is *not* enforced. Chinese engineering docs: [README.zh.md](README.zh.md),
> [docs/DOMAINS.md](docs/DOMAINS.md)（中文）.

Installed from the marketplace (npm `dsh-evergreen`, index `market/index.json`), or by hand —
see [Install](#install).

Changelog: [CHANGELOG.md](CHANGELOG.md).

---

## What it is

One shared, area-scoped knowledge and context layer over a single workspace. An **area** is a name plus a
set of paths — "which files this knowledge covers". Writes inside a covered path land directly;
writes outside become reviewable **proposals**; a one-line hint before each step names files
this session read that have since changed; the area list is generated into `AGENTS.local.md`,
which DSH injects; an activity-triggered **dream** session merges or splits areas, archives stale
entries, and rebuilds the list.

**Who it fits** (matched by behaviour, not job title): people who keep a long-lived knowledge
folder — notes/vault, runbooks and postmortems, decision logs and handovers, research or
material libraries — and who are happy to delegate the work but not the mess.

**Who it does not fit:** anyone wanting cross-workspace memory (workspace-scoped only),
semantic recall over past chats (that is session search), or real access control (naming is a
coordination act, not a permission). **Code-first workflows need a decision up front**: the gate
intercepts *every* uncovered path, source files included — either register `src/` as an area or
set `gateEnabled: false`.

## Install

Requires DSH **0.3.0-rc.1 or newer** and Node `^24.22.3 || >=26.13.1` (the same Node range DSH
itself requires). The marketplace filters by
`engines.dsh`, so an incompatible Host never offers the version.

```bash
# Marketplace: 插件 → 实验性插件 → Custom plugin indexes → 添加索引源 → 发现 → 安装
# Or by hand:
dsh plugin --profile web add dsh-evergreen
```

Right after a release, pin the version (`dsh-evergreen@0.2.2`): `dsh plugin add` resolves
through pnpm, which skips versions published less than 24 hours ago.

Index source for the Discover tab:
`https://q8247990.github.io/dsh-evergreen/index.json` (Plugins → Experimental plugins →
Custom plugin indexes → Add index source).

`dsh plugin add` appends the bundle to the profile's `dsh.profile.bundles` (verified against
`dsh-plugin-manager`); restart the hosted app (`dsh web`, or DSH Desktop) so the profile boots
with it.

```bash
dsh --profile web --dump-config | grep dsh-evergreen   # expect an `- id: dsh-evergreen` row
dsh --profile web plugin why dsh-evergreen             # which layer installed it
```

Installing it starts nothing recording: a workspace acts only after it is activated there, in one
sentence ([Activation](#activation-one-workspace-at-a-time)). Everywhere else the plugin holds two
tools and writes no files.

To remove it: `dsh plugin --profile web remove dsh-evergreen`, then delete
`<workspace>/.dsh-evergreen/` and the generated `<workspace>/AGENTS.local.md`. Nothing is
stored anywhere else.

## Quick start

Nothing is recorded in a workspace until you open that workspace for it — in one sentence, to the
model. Area tools are for the model to call; a person asks in ordinary language:

```text
Start project memory in this workspace.
Register RUNBOOK.md as an area called "Runbooks".
Keep model notes in an area called "Model service", as its own document.
Tidy this workspace whenever knowledge changes — a light run.
```

The first sentence is all a brand-new workspace needs before it does anything else; see
[Activation](#activation-one-workspace-at-a-time).

New workspaces keep domain docs under `.dsh-evergreen/docs/`; existing documents may stay where
they are. The name is the handle — it is what a model matches on when deciding whether an area
already exists, so write it in words that describe the knowledge.

What follows from opening an area:

- writing `.dsh-evergreen/docs/RUNBOOK.md` or anything under `.dsh-evergreen/docs/models/`
  succeeds directly;
- writing `notes/scratch.md` is denied and its content is saved under
  `.dsh-evergreen/proposals/`, with a hint to register an area if it will last;
- a file this session read that changed elsewhere produces one line —
  `[常青] .dsh-evergreen/docs/RUNBOOK.md 已在 11:07 更新；需要最新内容请重读。` — before the next step;
- `.dsh-evergreen/history/Runbooks.md` gains one line per covered write.

## How it works

**Where state lives.** On DSH 0.4 the state root is the default environment's main directory of the
DSH workspace the Session belongs to, so every Session in that workspace shares one
`.dsh-evergreen/`. Without the workspace registry it falls back to the Session's original project
directory. Relative file-tool paths always resolve against the Session's *current* working
directory, not the original one; a legacy state directory found under an older Session's
subdirectory is moved once into the workspace main directory when first seen.

### Layers

| Layer | Where | When | Written by |
|---|---|---|---|
| Instructions | `AGENTS.md`; `AGENTS.local.md` (generated area list) | always-on | humans; the plugin generates the overlay, agents cannot write it |
| Area knowledge | Markdown under `.dsh-evergreen/docs/` (or any registered path) | on demand | direct writes when covered, proposals otherwise |
| History | `.dsh-evergreen/history/<area>.md` | read only when needed | append-only, one line per **covered** write |
| Archive | `.dsh-evergreen/history/archive/` | only when restoring | moved in, never deleted |

Precedence: instructions > areas > history.

### Coverage, proposals, and what "atomic" means

An area covers a file when the file is at or below one of the area's paths. Coverage is a
naming boundary, not a permission. The plugin keeps the write path honest by asking the session
to *name* the place it is writing to.

| Tool | Covered | Not covered |
|---|---|---|
| `write`, `edit` | direct write | one proposal; the call is denied with the proposal id |
| `apply_patch` | direct write | **nothing is written** — the call is denied as a whole, and one proposal is saved *per uncovered file*, each carrying the whole patch text |
| `bash`, manual edits | allowed | not intercepted; use DSH permissions or a sandbox when isolation is required |

"Atomic" is about the gate: a call is decided as a unit, never half-gated. It says nothing about
DSH's own `apply_patch`, which applies operations in order, stops at the first failure, and does
not roll back.

Exemptions: plugin state under `.dsh-evergreen/` is writable without an area, except
`domains.json` (use the tools) and `.dsh-evergreen/docs/` (that subtree is knowledge, so it
still needs an area).

`evergreen_apply_proposal` applies a pending `write`/`edit` proposal; it refuses while the
target is still uncovered unless `force: true`, and refuses instruction-layer targets (`AGENTS.md`,
`AGENTS.local.md`) even with `force`. `force` is not recorded anywhere — the proposal file is
updated with status and time only. `apply_patch` proposals are **recorded, not replayed**: apply
the patch by hand. Proposals are `<id>.json` (what gets replayed) plus `<id>.md` (for reading);
deleting either `<id>.md` alone does not remove the proposal.

### Generated list and injection

Whenever areas change, the plugin rewrites one generated file: `AGENTS.local.md` at the
workspace root, first line a `<!-- generated by dsh-evergreen; do not edit -->` marker.
`domains.json` is the only registry; `AGENTS.local.md` is the only generated view.

DSH's instructions plugin lists `AGENTS.local.md` in its default `localInstructionFileCandidates`,
loaded after `AGENTS.md`, and includes the project directory even without a root marker — so **a
new session sees the area list on its first request** without calling `evergreen_index`.

Rules:

- an existing `AGENTS.local.md` without the marker is never overwritten; the tool response reports the conflict;
- when there are no areas, the generated overlay is removed;
- agents may `write`/`edit` `AGENTS.local.md` only as a proposal, and that proposal can never be
  applied by the tool — instruction-layer changes are made by hand;
- the overlay is capped at 4 KiB: areas past the cap collapse into one `…共 N 个领域` line
  (`evergreen_domains` shows all);
- area names are injected verbatim, so keep them descriptive, never imperative;
- DSH does not watch external edits: a running session refreshes after its next `read`/`write`/`edit`
  in that directory or on resume; a new session always gets the latest;
- if the workspace is a git repository, add `AGENTS.local.md` to `.gitignore` (it is generated).

### Freshness hint

- Per-session read set: `path → mtime` captured after each successful `read` (in-memory
  `WeakMap`, dropped with the session, never persisted).
- Before every step, changed files are compared and reported files leave the set, so a change is
  announced **once** per session.
- One line, ≤ 120 characters, at most three file names, no diff, no content.
- A session's own `write`/`edit`/`apply_patch` never triggers its own hint.
- Detection is mtime-based: a write that restores a byte-identical mtime is not reported.

### Areas: open, merge, split, retire

Any session may open an area with a name and paths; duplicates and overlaps are legal and the
dream cleans them up. Names are ≤ 80 characters and matched **exactly** — no case or width
normalisation.

- `evergreen_open_domain` — open paths, or extend an area by passing its name; reuses existing
  areas only when **every** path is already covered (partly covered opens a new area and reports
  nearby ones);
- `evergreen_merge_domains` — union paths, append the sources' history under `## 合并自 <name>`, archive their history files, rebuild the list;
- `evergreen_split_domain` — every existing path must go to exactly one part (a directory may be replaced by all of its files), and a part may add new sibling documents in the same directory; documents are never moved or rewritten;
- `evergreen_rename_domain` — rename; the history file follows;
- `evergreen_remove_domain` — retire; documents stay, history is archived.

The full policy is in [docs/DOMAINS.md](docs/DOMAINS.md)（中文）.

### Dream

One task, one session, two wake reasons. `evergreen_dream` creates or updates **one** scheduled
task per workspace (view → edit with `expectedUpdatedAt`, one retry on `schedule_conflict`) and
**one dedicated session** per workspace: the destination is `{kind:'new_once', create:{cwd}}`, so
the first delivery creates that session and every later delivery continues **in the same session** —
never one session per run. The Host names the created session after the task, so both are called
**梦** (also the default title; the `new` destination would instead add a launch timestamp). An edit
rewrites the destination only when the stored one is a legacy `{kind:'new'}` task, which migrates it
once; otherwise the session one run created is the one the next run uses. The task id is recorded
only after a successful create, so a failure leaves no broken task.

If you archive or delete that one session, deliveries fail with `schedule/target-archived`: remove the
task in the task manager and ask again — with no task stored, a fresh dream session is armed.

**Activity wakes it; the schedule is only the floor.** `everyHours` defaults to 168 (weekly) because
frequency is no longer how the dream keeps up: after a write to a covered path succeeds, the plugin
opens a quiet window (`quietMinutes`, default 30) and then asks its own question — *did the change
record learn of knowledge moving since the last start?* — and if it did, the dream is woken via
`schedule.run(id)`,
which **delivers without consuming or moving the occurrence**. So the standing schedule stays exactly
where it was, and a week of quiet work triggers no activity wake; the weekly heartbeat is the one
check that still runs. Guards: pending work only (`dreamDue` with
the age floor excluded); one pending wake per workspace — further writes in the same burst join it
instead of stacking; never woken by the dream's own writes, or while a run is in flight, or when a
standing occurrence is due within the quiet window; at least 6 hours between activity wakes (kept in
`dream.json`, so it survives a restart); re-decided at fire time, so a burst that already
consolidated inside the window wakes nothing. `events: false` returns to pure-periodic.

**One change record, one cursor.** The workspace already has a change record: DSH's
`dsh-workspace-changes` snapshots the working tree before and after every top-level turn (plus
whole-file captures around file-tool edits), announces the changed files through a
`workspace/changes` Session event, and serves each file's turn-start/turn-end comparison. It keeps
those summaries only while that Session lives, so as each turn ends the plugin copies the
knowledge-file part — path, line counts, a bounded comparison excerpt — into
`.dsh-evergreen/changes.jsonl`. That record is the only change source the dream consults; the dream
ledger (`.dsh-evergreen/dream-ledger.json`) stores just its position in it: the sequence `mark` it
has looked up to, the `pending` work list not yet reported, the mtime of `domains.json` at the last
completed run, and the one dream Session's id so its own consolidation is never new work. `mark`
is written when a run **starts**, so anything recorded while the dream is still working stays newer
than it and is seen next time; `pending` is cleared when the report is written, so an interrupted
run is retried instead of lost. The decision is deterministic code, not a model judgement: a record entry after
the mark (the work list — those files plus their comparison excerpts), a changed registry, and for
the fallback check only, age since the last start. Overlap count, area count, document size and a
covered path that vanished are advisories, never triggers — a dream cannot make them false by
running. Nothing recorded and an unchanged registry means no activity wake at all; the weekly
heartbeat is the one check that still catches drift the turn recorder cannot see: hand edits
outside a turn, and shell work outside a repository.

The run's first step is a check: `evergreen_dream_check` (phase `ask` by default) answers
该整理 / 不用整理 with the reason and the work list. `phase: 'start'` records the mark and returns
that work list; `phase: 'end'` (also triggered automatically when the report is written) clears it.
On 不用整理 the session replies with that one line and stops — no other tool call, and no report
written, so the next real trigger is not muted either. On 该整理 it works the bounded, self-contained
prompt: light sleep "≤3 minutes, ≤50 entries", deep sleep "≤15 minutes, ≤200 entries"; merge
overlapping, duplicate, or one-or-two-file areas; split areas covering unrelated topics; rename
unclear names; retire dead ones; archive stale entries (never delete); rebuild the list; overwrite
`.dsh-evergreen/dreams.md`, whose first line records the trigger and the check verdict. Because the
session is reused, it is also told not to recap the previous dream. The prompt no longer embeds the
area list — the delivered text is what the task stored, so a baked list is a map of weeks ago.

Those budgets are **instructions to the model, not limits the plugin enforces** — there is no
timer, counter, or hard stop in the code. The same is true of the archiving itself: the code
archives only *history* files; moving stale entries into `.dsh-evergreen/archive/` is something
the dream session is asked to do, and that directory is not created by the plugin.

The tool is mounted only when a Schedule service exists, so on a Host without one it is simply
absent. On a Host that has Schedule but cannot create sessions, `evergreen_dream` returns an
explicit message instead of leaving a task behind.

### Teams

Team task write scopes are advisory. dsh-evergreen reads them and reports which area each scope
belongs to, and which belong to no area (`evergreen_teams`); a write target claimed by another
owner's `pending`/`in_progress` task becomes a proposal whose reason names that task. Tasks,
dependencies, and assignment stay in `@deepseek-ai/dsh-agent-team`.

## Tools

| Tool | Purpose |
|---|---|
| `evergreen_status` | **resident** — is this workspace activated, active, or disabled, and what to say next |
| `evergreen_activate` | **resident** — activate or disable this workspace (`enabled`, optional `note`) |
| `evergreen_open_domain` | open/name an area (same name extends, full coverage reuses) |
| `evergreen_domains` | list areas and their paths |
| `evergreen_index` | rebuild `AGENTS.local.md` |
| `evergreen_merge_domains` | fold areas into one (union paths, merge history) |
| `evergreen_split_domain` | split one area into several (every existing path assigned) |
| `evergreen_rename_domain` | rename an area (history follows) |
| `evergreen_remove_domain` | retire an area; documents stay, history archived |
| `evergreen_proposals` | list pending/applied write proposals |
| `evergreen_apply_proposal` | apply a pending `write`/`edit` proposal (`force` to skip the coverage check) |
| `evergreen_history` | append a one-line note to an area's history |
| `evergreen_teams` | align Team `writeScopes` with areas |
| `evergreen_dream` | one task + one dedicated Session per workspace: weekly fallback, activity trigger |
| `evergreen_dream_check` | read-only: should the dream run now, and why / why not |

Every row except the two resident tools is registered **only in an activated workspace**, so an
unactivated one pays nothing for it. `evergreen_dream` and `evergreen_teams` additionally mount only
when their services exist.

All model-facing text — tool descriptions, denial reasons, hints, history headers, dream reports,
and the area rows of the generated overlay — is currently **Chinese**.

## State on disk

```text
<workspace>/
├── AGENTS.local.md        # generated area list, injected by DSH (do not edit)
└── .dsh-evergreen/
    ├── activation.json    # this workspace's opt-in record (see Activation)
    ├── docs/              # domain docs
    ├── domains.json       # registry: name / paths (tools only)
    ├── dream.json         # the one dream task for this workspace
    ├── AGENTS.local.md.disabled  # the generated overlay, parked here while deactivated
    ├── dreams.md          # latest dream report (overwritten each run)
    ├── changes.jsonl      # knowledge files each turn changed (from DSH workspace-changes)
    ├── dream-ledger.json  # the dream's cursor into that record
    ├── history/<name>.md  # append-only lines
    ├── history/archive/   # merged/split/renamed/removed history
    └── proposals/         # <id>.json + <id>.md per intercepted write
```

State belongs to the current workspace; copying the workspace moves it. Nothing is written outside
the workspace.

## Configuration

| Key | Default | Meaning | Off means |
|---|---|---|---|
| `hintEnabled` | `true` | one-line freshness hint before a step | sessions may work from a stale read |
| `gateEnabled` | `true` | uncovered writes become proposals | writes land anywhere, unreviewed |
| `historyEnabled` | `true` | append a history line after a covered write | no timeline; `evergreen_history` still works |

```yaml
- id: dsh-evergreen
  config:
    hintEnabled: true
    gateEnabled: true
    historyEnabled: true
```

These three keys are the only configuration. **Which workspaces the plugin acts in is not one of
them**: that lives in the workspace, see below.

### Activation: one workspace at a time

The scope belongs to the repository, not to the profile: `.dsh-evergreen/activation.json`.

```json
{ "enabled": true, "at": "2026-12-26T10:40:00+08:00", "note": "optional, human-readable" }
```

| On disk | What the plugin does there |
|---|---|
| no `.dsh-evergreen/`, or no `activation.json` | not activated: only `evergreen_status` / `evergreen_activate` exist; no hooks, nothing written |
| `enabled: true` | everything works: areas, proposals, hints, history, change record, dream |
| `enabled: false` | like unactivated, but every file is kept and `note` is shown by `evergreen_status` |

- Activation and disabling are **said, not typed**: `把这个项目开一份项目记忆` / `这个项目别再记了`.
  The two resident tools are what makes that possible in a workspace where nothing else is registered.
- `enabled: false` retracts the plugin's own output: the generated `AGENTS.local.md` moves to
  `.dsh-evergreen/AGENTS.local.md.disabled` and the workspace's dream schedule is paused. Both are
  restored on activation. Nothing else is deleted, ever.
- `.dsh-evergreen/` with areas but no `activation.json` (only `docs/` was committed, or the folder
  was copied in) counts as unactivated, and `evergreen_status` says it found N areas and offers to
  activate — it is never silently treated as empty.
- A read-only workspace cannot be activated: the marker cannot be written, and neither could any
  knowledge. The tool says so instead of writing anywhere else.
- Commit `activation.json` with the repository if the intent is shared; add it to `.gitignore` if
  it is only your preference on this machine.
- "Never on this machine" is not a plugin setting: switch the bundle off on the Plugins page.
- **Upgrading never silences a workspace you were already using.** The import is lazy, per workspace,
  and it asks for evidence of real use: on first access a workspace the old policy enabled **and**
  holding a generated `AGENTS.local.md`, a `dream.json`, a `changes.jsonl`, or a parked overlay is
  written `{ "enabled": true, "note": "从旧版配置自动迁移（这里本来就在生效）" }` and carries on
  unchanged. Committed knowledge alone (`domains.json` + `docs/`) is deliberately not evidence — that
  is a project being shared, so it stays unactivated and `evergreen_status` says it found N areas
  there rather than reporting an empty workspace. Never written, or excluded by the old policy: no
  marker, stays inert.
- `enabledWorkspaces`, `disabledWorkspaces`, and the deprecated `workspaces` stay in the schema as
  read-once-and-deprecated (so existing profiles still load), and no longer decide the scope; they
  leave the schema in a later minor.

Design record and acceptance checklist: [docs/SCOPE.md](docs/SCOPE.md).

## Limits

- **Cooperation layer, not a security boundary.** `bash` and hand edits bypass the check, and any
  session may open an area.
- **Local execution hosts only.** The gate and freshness tracking read and write this machine. A
  Session whose tool calls target another execution host keeps only the two resident tools there;
  its remote files are not tracked or governed.
- **Activated workspaces only.** Nothing is recorded, gated, or written in a workspace that was not
  activated there; a read-only workspace cannot be activated.
- **Workspace only.** Paths outside it are not governed.
- **The document is the source of truth.** Knowledge lives in area documents; the session log is
  the audit trail. New facts replace old ones; history keeps timestamps.
- **Dream is upstream of a Session-creating Host**, and its budgets are prompt-level. The due decision
  itself is local filesystem code; a quiet workspace gets no activity wake, only the weekly fallback
  check (see [Dream](#dream)).
- **Team scopes are advisory**; overlap produces proposals, not locks.
- **`apply_patch` proposals are recorded, not replayed**; only `write`/`edit` proposals apply by tool.
- **The registry has no file lock.** Concurrent `open`/`merge`/`split` from several sessions can
  lose an update (known trade-off).
- **Read sets are per process.** A Host restart forgets what sessions had read.

## Development

```bash
pnpm install
pnpm build
node --test test/          # 44 smoke tests
dsh --profile verify --dump-config | grep dsh-evergreen
```

Docs map: [docs/DOMAINS.md](docs/DOMAINS.md) area policy,
[docs/SCOPE.md](docs/SCOPE.md) activation and scope (Chinese).

## License

MIT
