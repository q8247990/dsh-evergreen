# dsh-evergreen

**Keep every session in one workspace on the same page.**

Shared, area-scoped knowledge for DeepSeek Harness — with proposals instead of silent
writes to unnamed places, one-line freshness hints, and a scheduled dream session. No
ledger, no memory layer, no approval prompts, no ownership model.

[中文](README.zh.md) | English

---

## Why

A workspace runs many sessions: interactive, scheduled, delegated. Each carries its own
context, so the same fact is remembered three times, one status file is overwritten twice,
and a collaboration disappears when the session ends.

dsh-evergreen gives the workspace one shared substrate:

- **Areas** (domains) are just named sets of paths: which files this knowledge covers.
  Any session that meets a new area opens one; there is no owner field to fill in.
- **Writes** to a covered path land directly and atomically. Writes to a path no area
  covers become reviewable **proposals** instead of failing or asking for approval.
- **Freshness** is checked where it matters: before a session takes its next step it gets
  one line naming the files it read that have since changed.
- **Dream** is a workspace session on a schedule: merge duplicate areas, consolidate,
  archive, rebuild the index, write `dreams.md`. Each run is fresh and bounded.

## Install

Requires DSH **0.2.3-alpha.2 or newer** (older versions are not supported) and Node ≥ 20.

```bash
# from the plugin marketplace, or directly:
dsh plugin --profile web add dsh-evergreen
```

`dsh plugin add` appends the bundle to the profile's `dsh.profile.bundles`; restart the
hosted app (`dsh web`, or the DSH Desktop app) so the profile boots with it.

Verify the plugin is mounted:

```bash
dsh --profile web --dump-config | grep dsh-evergreen
```

## Quick start

In a workspace you already use, open the areas as you meet them:

```text
Call evergreen_open_domain: name="托管主机", paths=["HOSTS.md"]
Call evergreen_open_domain: name="推理栈", paths=["INFERENCE_STACK.md", "docs/inference"]
Call evergreen_open_domain: name="NAS 与访问通道", paths=["NAS.md", "NAS_OPENAPI.md"]
```

The name is required and is the handle every later tool uses: it is what a model matches
on when deciding whether an area already exists, so write it in words that describe the
knowledge. There is no id. Opening a path that is already covered returns the existing
area and creates nothing; a new area reports nearby areas so a duplicate can be merged.
That writes `.dsh/memory/domains.json` and builds `.dsh/memory/index.md`. From then on:

- writing `HOSTS.md` or anything under `docs/inference/` succeeds directly;
- writing `notes/scratch.md` returns a denial whose content is saved under
  `.dsh/memory/proposals/`, with a hint to open an area if it is long-lived;
- reading a file and then changing it elsewhere produces
  `[常青] HOSTS.md 已在 11:07 更新；需要最新内容请重读。` before the next step;
- `evergreen_dream` schedules the periodic consolidation session.

## How it works

### Layers

| Layer | Where | When | Written by |
|---|---|---|---|
| Instructions | `AGENTS.md` | every step | humans; the plugin only reads |
| Area knowledge | Markdown under area paths | on demand | direct writes when covered, proposals otherwise |
| History | `.dsh/memory/history/<area>.md` | never loaded proactively | append-only, one line per write |
| Archive | `.dsh/memory/archive/` | only when restoring | moved in, never deleted |

Precedence: instructions > areas > history. There is deliberately **no memory layer** —
`AGENTS.md` is already the always-on instruction channel.

### Coverage and proposals

An area covers a file when the file is at or below one of the area's paths. Coverage is
only a naming boundary, not a permission: any session can open an area. The plugin keeps
the write path honest by asking the session to *name* the place it is writing to.

| Tool | Covered | Not covered / `AGENTS.md` |
|---|---|---|
| `write`, `edit` | atomic direct write | saved as a proposal, call denied with the proposal id |
| `apply_patch` | direct write | one proposal per touched file |
| `bash`, manual edits | allowed | not intercepted — a documented gap, not a security boundary |

`evergreen_apply_proposal` re-applies a pending proposal. It refuses while the target is
still uncovered; `force: true` records an explicit override. Proposals are plain JSON +
Markdown, so a human can read, edit, or delete them.

### Freshness hint

- Per-session read set: `path → mtime` captured after each successful `read`.
- Before every step, changed files are compared; the reported files leave the set, so a
  change is announced **once** per session.
- One line, ≤ 120 characters, at most three file names, no diff, no content.
- A session's own `write`/`edit`/`apply_patch` never triggers its own hint.

### Areas: open, merge, retire

Any session may open an area; no owner, no assignment. Duplicates and overlaps are legal —
the dream cleans them up.

- `evergreen_open_domain` — open paths, or extend an area by passing its name;
- `evergreen_merge_domains` — fold one or more areas into another: union paths, append the
  sources' history under `## 合并自 <name>`, archive their history files, rebuild the index;
- `evergreen_rename_domain` — rename the area; the history file follows;
- `evergreen_remove_domain` — retire an area; documents stay, history is archived.

There is no `writeScopes`/`owner` split any more: an area's `paths` are both what it
indexes and what it covers for writing. The full policy — when to open, when two areas
should merge, what merge does and does not touch — is in [docs/DOMAINS.md](docs/DOMAINS.md).

### Dream

`evergreen_dream` creates (or updates) one Schedule task with `target: new`, so every run
opens a fresh session in the same workspace. Its prompt is self-contained and bounded:

- light sleep: ≤ 3 minutes, ≤ 50 entries; deep sleep: ≤ 15 minutes, ≤ 200 entries;
- **merge areas**: overlapping, duplicate, or one-or-two-file areas with no distinct role;
  rename unclear names; retire dead ones;
- consolidate `.dsh/memory/unfiled/` into area docs (areas first, instructions only as proposals);
- archive stale entries (never delete), rebuild the index;
- overwrite `.dsh/memory/dreams.md` with the latest report only.

> Dream sessions need a Host that can create Sessions. The web app can; a headless
> one-shot host cannot, and `evergreen_dream` then returns an explicit message instead of
> leaving a broken task behind.

### Teams

Team task write scopes are advisory by design. dsh-evergreen reads them and:

- reports which area every task scope belongs to, and which scopes belong to no area
  (`evergreen_teams`);
- treats a write target claimed by another owner's open task as unnameable, so it becomes
  a proposal with the claiming task named in the reason.

No new task concept is introduced: tasks, dependencies, and assignment stay in
`@deepseek-ai/dsh-agent-team`.

## Tools

| Tool | Purpose |
|---|---|
| `evergreen_open_domain` | open/name an area (same name extends, full coverage reuses) |
| `evergreen_domains` | list areas and their paths |
| `evergreen_index` | rebuild `.dsh/memory/index.md` |
| `evergreen_merge_domains` | fold areas into one (union paths, merge history) |
| `evergreen_rename_domain` | rename an area id (history follows) |
| `evergreen_remove_domain` | retire an area; documents stay, history archived |
| `evergreen_proposals` | list pending/applied write proposals |
| `evergreen_apply_proposal` | apply a pending proposal (`force` for an explicit override) |
| `evergreen_history` | append a one-line note to an area's history |
| `evergreen_teams` | align Team `writeScopes` with areas |
| `evergreen_dream` | schedule/update the dream session |

## State on disk

```text
<workspace>/.dsh/memory/
├── domains.json     # registry: name / paths
├── index.md         # generated; do not edit
├── dream.json       # the one dream task for this workspace
├── dreams.md        # latest dream report (overwritten each run)
├── history/<name>.md # append-only lines
├── history/archive/ # merged/renamed/removed history
├── proposals/       # <id>.json + <id>.md per intercepted write
├── unfiled/         # one fact per file, consolidated by the dream
└── archive/         # moved out of area docs, never deleted
```

Everything is workspace-scoped: another workspace neither reads nor writes this state.
Migrating means copying the directory. Registries written by 0.1.x (`roots` /
`writeScopes` / `owner`) are read as `paths` and rewritten on the next change.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `hintEnabled` | `true` | one-line freshness hint before a step |
| `gateEnabled` | `true` | uncovered writes become proposals |
| `historyEnabled` | `true` | append a history line after a covered write |

```yaml
- id: dsh-evergreen
  config:
    hintEnabled: true
    gateEnabled: true
    historyEnabled: true
```

## Limits

- **Cooperation layer, not a security boundary.** `bash` and hand edits bypass the check,
  and any session may open an area. Naming is a coordination act, not a permission grant.
- **Workspace only.** Paths outside the workspace are not governed.
- **No ledger, no replay, no audit.** The document is the source of truth; the session log
  is the audit trail.
- **No adjudication.** New facts overwrite old ones; history keeps timestamps.
- **Dream is upstream of a Session-creating Host** (see above).
- **Team scopes are advisory**; overlap produces proposals, not locks.
- **`apply_patch` proposals are recorded, not replayed** — review and apply the patch by hand;
  only `write` and `edit` proposals can be applied by the tool.

## Development

```bash
pnpm install
pnpm build
node --test test/
```

A ready-made headless test profile lives in `docs/PLAN.md`; it is how the acceptance runs
were performed against a copy of a real notes workspace.

## License

MIT
