# dsh-evergreen

**Keep every session in one workspace on the same page.**

> **Two documents, two readers.** What a user reads inside DSH (**Plugins → Discover →
> Evergreen**) is [MARKET.md](MARKET.md) / [MARKET.zh.md](MARKET.zh.md) — outcome-first, no
> internals. This README is for people reading the source: contracts, mechanisms, limits, and
> what is *not* enforced. Chinese engineering docs: [README.zh.md](README.zh.md),
> [docs/](docs/)（中文）.

Installed from the marketplace (npm `dsh-evergreen`, index `market/index.json`), or by hand —
see [Install](#install).

---

## What it is

One shared, area-scoped knowledge layer over a single workspace. An **area** is a name plus a
set of paths — "which files this knowledge covers". Writes inside a covered path land directly;
writes outside become reviewable **proposals**; a one-line hint before each step names files
this session read that have since changed; the area list is generated into `AGENTS.local.md`,
which DSH injects; a periodic **dream** session merges or splits areas, archives stale entries,
and rebuilds the list.

**Who it fits** (matched by behaviour, not job title): people who keep a long-lived knowledge
folder — notes/vault, runbooks and postmortems, decision logs and handovers, research or
material libraries — and who are happy to delegate the work but not the mess.

**Who it does not fit:** anyone wanting cross-workspace memory (workspace-scoped only),
semantic recall over past chats (that is session search), or real access control (naming is a
coordination act, not a permission). **Code-first workflows need a decision up front**: the gate
intercepts *every* uncovered path, source files included — either register `src/` as an area or
set `gateEnabled: false`.

## Install

Requires DSH **0.2.3-alpha.2 or newer** and Node ≥ 20. The marketplace filters by
`engines.dsh`, so an incompatible Host never offers the version.

```bash
# Marketplace: 插件 → 实验性插件 → Custom plugin indexes → 添加索引源 → 发现 → 安装
# Or by hand:
dsh plugin --profile web add dsh-evergreen
```

Right after a release, pin the version (`dsh-evergreen@0.1.0`): `dsh plugin add` resolves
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

To remove it: `dsh plugin --profile web remove dsh-evergreen`, then delete
`<workspace>/.dsh-evergreen/` and the generated `<workspace>/AGENTS.local.md`. Nothing is
stored anywhere else.

## Quick start

Area tools are for the model to call; a person asks in ordinary language:

```text
Register HOSTS.md as an area called "Hosts".
Keep inference notes in an area called "Inference stack", as its own document.
Every day at 03:00, tidy this workspace yourself — a light run.
```

New workspaces keep domain docs under `.dsh-evergreen/docs/`; existing documents may stay where
they are. The name is the handle — it is what a model matches on when deciding whether an area
already exists, so write it in words that describe the knowledge.

What follows from opening an area:

- writing `.dsh-evergreen/docs/HOSTS.md` or anything under `.dsh-evergreen/docs/inference/`
  succeeds directly;
- writing `notes/scratch.md` is denied and its content is saved under
  `.dsh-evergreen/proposals/`, with a hint to register an area if it will last;
- a file this session read that changed elsewhere produces one line —
  `[常青] .dsh-evergreen/docs/HOSTS.md 已在 11:07 更新；需要最新内容请重读。` — before the next step;
- `.dsh-evergreen/history/Hosts.md` gains one line per covered write.

## How it works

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

`evergreen_dream` creates or updates **one** scheduled task per workspace (view → edit with
`expectedUpdatedAt`, one retry on `schedule_conflict`); every run opens a fresh session in the
same workspace via `{kind:'new', create:{cwd}}`, and the task id is recorded only after a
successful create, so a failure leaves no broken task.

The run is given a bounded, self-contained prompt: light sleep says "≤3 minutes, ≤50 entries",
deep sleep "≤15 minutes, ≤200 entries"; merge overlapping, duplicate, or one-or-two-file areas;
split areas that cover unrelated topics; rename unclear names; retire dead ones; archive stale
entries (never delete); rebuild the list; overwrite `.dsh-evergreen/dreams.md` with the latest
report.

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
| `evergreen_dream` | schedule/update the dream session |

`evergreen_dream` and `evergreen_teams` mount only when their services exist.

All model-facing text — tool descriptions, denial reasons, hints, history headers, dream reports,
and the area rows of the generated overlay — is currently **Chinese**.

## State on disk

```text
<workspace>/
├── AGENTS.local.md        # generated area list, injected by DSH (do not edit)
└── .dsh-evergreen/
    ├── docs/              # domain docs
    ├── domains.json       # registry: name / paths (tools only)
    ├── dream.json         # the one dream task for this workspace
    ├── dreams.md          # latest dream report (overwritten each run)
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
| `workspaces` | `[]` (all) | absolute workspace directories this plugin acts in | a workspace outside the list sees no tools, hints, gate, or history |

```yaml
- id: dsh-evergreen
  config:
    hintEnabled: true
    gateEnabled: true
    historyEnabled: true
    workspaces:
      - /home/me/ops
```

### Per-workspace activation

DSH mounts a plugin once per **profile**, not per workspace. `workspaces` narrows the mount to
the directories you name, so one profile can run several workspaces with the plugin on in some
and completely absent in the others:

- an empty list (the default) or a `*` entry means every workspace — the behaviour before this
  key existed; set the list explicitly to scope it;
- entries are compared after `path.resolve`, so use the workspace directory itself (the same
  path DSH shows in the sidebar); a leading `~/` expands to the host user's home;
- outside the list the twelve tools are not registered into the prompt at all (no schema or
  token cost), and the freshness hint, write gate, and history hooks return immediately;
- disabling a workspace deletes nothing: `.dsh-evergreen/` and the generated `AGENTS.local.md`
  stay on disk, and adding the path back restores the previous state. Remove `AGENTS.local.md`
  by hand if the generated overlay should disappear while disabled;
- a dream task already scheduled inside a disabled workspace keeps firing; delete that schedule
  task (or re-enable the workspace) if it should stop.

## Limits

- **Cooperation layer, not a security boundary.** `bash` and hand edits bypass the check, and any
  session may open an area.
- **Workspace only.** Paths outside it are not governed.
- **The document is the source of truth.** Knowledge lives in area documents; the session log is
  the audit trail. New facts replace old ones; history keeps timestamps.
- **Dream is upstream of a Session-creating Host**, and its budgets are prompt-level (see
  [Dream](#dream)).
- **Team scopes are advisory**; overlap produces proposals, not locks.
- **`apply_patch` proposals are recorded, not replayed**; only `write`/`edit` proposals apply by tool.
- **The registry has no file lock.** Concurrent `open`/`merge`/`split` from several sessions can
  lose an update (known trade-off, tracked in [docs/AUDIT-2026-12-10.md](docs/AUDIT-2026-12-10.md)（中文）).
- **Read sets are per process.** A Host restart forgets what sessions had read.

## Development

```bash
pnpm install
pnpm build
node --test test/          # 31 smoke tests
dsh --profile evergreentest --dump-config | grep dsh-evergreen
```

Docs map: [docs/SPEC.md](docs/SPEC.md) concept spec and hook contracts ·
[docs/DOMAINS.md](docs/DOMAINS.md) area policy · [docs/OVERVIEW.md](docs/OVERVIEW.md) design
rationale · [docs/PLAN.md](docs/PLAN.md) acceptance checklist · [docs/PUBLISH.md](docs/PUBLISH.md)
release and index hosting · [docs/AUDIT-2026-12-10.md](docs/AUDIT-2026-12-10.md) audit notes
(all of `docs/` is currently Chinese).

## License

MIT
