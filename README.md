# dsh-evergreen

**Keep every session in one workspace on the same page.**

Shared, domain-owned knowledge for DeepSeek Harness — with proposals instead of silent
out-of-scope writes, one-line freshness hints, and a scheduled dream session. No ledger,
no memory layer, no approval prompts.

[中文](README.zh.md) | English

---

## Why

A workspace runs many sessions: interactive, scheduled, delegated. Each carries its own
context, so the same fact is remembered three times, one status file is overwritten twice,
and a collaboration disappears when the session ends.

dsh-evergreen gives the workspace one shared substrate:

- **Domains** own knowledge. A domain is a path (or file) plus an owner and a write scope.
- **Writes** inside a domain's scope land directly and atomically; writes outside every
  scope become reviewable **proposals** instead of failing or asking for approval.
- **Freshness** is checked where it matters: when a session is about to take its next step,
  it gets one line naming the files it read that have since changed.
- **Dream** is just a workspace session on a schedule: consolidate, archive, rebuild the
  index, write `dreams.md`. Each run is fresh and bounded.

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

In a workspace you already use, ask the agent to register its domains:

```text
Call evergreen_register_domain:
  id="hosts", owner="you", roots=["HOSTS.md"], writeScopes=["HOSTS.md"]
Call evergreen_register_domain:
  id="inference", owner="you", roots=["INFERENCE_STACK.md", "docs/inference"]
```

That writes `.dsh/memory/domains.json` and builds `.dsh/memory/index.md`. From then on:

- writing `HOSTS.md` or anything under `docs/inference/` succeeds directly;
- writing `notes/scratch.md` returns a denial whose content is saved under
  `.dsh/memory/proposals/`, ready to review and apply;
- reading a file and then changing it elsewhere produces
  `[常青] HOSTS.md 已在 11:07 更新；需要最新内容请重读。` before the next step;
- `evergreen_dream` schedules the periodic consolidation session.

## How it works

### Layers

| Layer | Where | When | Written by |
|---|---|---|---|
| Instructions | `AGENTS.md` | every step | humans; the plugin only reads |
| Domain knowledge | Markdown under domain roots | on demand | direct writes inside scope, proposals outside |
| History | `.dsh/memory/history/<domain>.md` | never loaded proactively | append-only, one line per write |
| Archive | `.dsh/memory/archive/` | only when restoring | moved in, never deleted |

Precedence: instructions > domain > history. There is deliberately **no memory layer** —
`AGENTS.md` is already the always-on instruction channel.

### Write routing

| Tool | In scope | Out of scope |
|---|---|---|
| `write`, `edit` | atomic direct write | saved as a proposal, call denied with the proposal id |
| `apply_patch` | direct write | one proposal per touched file |
| `bash`, manual edits | allowed | not gated — a documented gap, not a security boundary |

`evergreen_apply_proposal` re-applies a pending proposal. It refuses while the target is
still outside every write scope; `force: true` records an explicit, human-approved override.
Proposals are plain JSON + Markdown, so a human can read, edit, or delete them.

### Freshness hint

- Per-session read set: `path → mtime` captured after each successful `read`.
- Before every step, changed files are compared; the reported files leave the set, so a
  change is announced **once** per session.
- One line, ≤ 120 characters, at most three file names, no diff, no content.
- A session's own `write`/`edit`/`apply_patch` never triggers its own hint.

### Domain lifecycle

Write scopes are kept **disjoint**; a registration that overlaps another domain's scope is refused.
Lifecycle operations are registry-level and never move or delete documents:

- `evergreen_register_domain` — create or update one domain;
- `evergreen_merge_domains` — fold one or more domains into another: union roots/scopes, append the
  sources' history under `## 合并自 <id>`, archive their history files, rebuild the index;
- `evergreen_rename_domain` — rename the id; the history file follows;
- `evergreen_remove_domain` — retire a domain; documents stay, history is archived.

Splitting is two steps: shrink the old domain's roots first, then register the new one. The full
policy — when a domain is worth creating, when two domains should merge, what merge does and does
not touch — is in [docs/DOMAINS.md](docs/DOMAINS.md).

### Dream

`evergreen_dream` creates (or updates) one Schedule task with `target: new`, so every run
opens a fresh session in the same workspace. Its prompt is self-contained and bounded:

- light sleep: ≤ 3 minutes, ≤ 50 entries; deep sleep: ≤ 15 minutes, ≤ 200 entries;
- consolidate `.dsh/memory/unfiled/` into domain docs (domain first, instructions only as proposals);
- archive stale entries (never delete), rebuild the index;
- overwrite `.dsh/memory/dreams.md` with the latest report only.

> Dream sessions need a Host that can create Sessions. The web app can; a headless
> one-shot host cannot, and `evergreen_dream` then returns an explicit message instead of
> leaving a broken task behind.

### Teams

Team task write scopes are advisory by design. dsh-evergreen reads them and:

- reports which domain every task scope belongs to, and which scopes belong to no domain
  (`evergreen_teams`);
- treats a write target claimed by another owner's open task as out of scope, so it becomes
  a proposal with the claiming task named in the reason.

No new task concept is introduced: tasks, dependencies, and ownership stay in
`@deepseek-ai/dsh-agent-team`.

## Tools

| Tool | Purpose |
|---|---|
| `evergreen_register_domain` | create/update a domain and rebuild the index |
| `evergreen_domains` | list domains, mark this session's home domain |
| `evergreen_index` | rebuild `.dsh/memory/index.md` |
| `evergreen_merge_domains` | fold domains into one (union roots/scopes, merge history) |
| `evergreen_rename_domain` | rename a domain id (history follows) |
| `evergreen_remove_domain` | retire a domain; documents stay, history archived |
| `evergreen_proposals` | list pending/applied write proposals |
| `evergreen_apply_proposal` | apply a pending proposal (`force` for a reviewed override) |
| `evergreen_history` | append a one-line note to a domain's history |
| `evergreen_teams` | align Team `writeScopes` with domains |
| `evergreen_dream` | schedule/update the dream session |

## State on disk

```text
<workspace>/.dsh/memory/
├── domains.json     # registry: id / owner / roots / writeScopes / driveMode
├── index.md         # generated; do not edit
├── dream.json       # the one dream task for this workspace
├── dreams.md        # latest dream report (overwritten each run)
├── history/<id>.md  # append-only lines
├── proposals/       # <id>.json + <id>.md per intercepted write
├── unfiled/         # one fact per file, consolidated by the dream
└── archive/         # moved out of domain docs, never deleted
```

Everything is workspace-scoped: another workspace neither reads nor writes this state.
Migrating means copying the directory.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `hintEnabled` | `true` | one-line freshness hint before a step |
| `gateEnabled` | `true` | out-of-scope writes become proposals |
| `historyEnabled` | `true` | append a history line after an in-scope write |

```yaml
- id: dsh-evergreen
  config:
    hintEnabled: true
    gateEnabled: true
    historyEnabled: true
```

## Limits

- **Cooperation layer, not a security boundary.** `bash` and hand edits bypass the gate.
- **Workspace only.** Paths outside the workspace are not governed.
- **No ledger, no replay, no audit.** The document is the source of truth; the session log
  is the audit trail.
- **No adjudication.** New facts overwrite old ones; history keeps timestamps.
- **Dream is upstream of a Session-creating Host** (see above).
- **Team scopes are advisory**; overlap produces proposals, not locks.

## Development

```bash
pnpm install
pnpm build
node --test test/
```

A ready-made headless test profile lives in `docs/PLAN.md`; it is how the P0–P3 acceptance
run was performed against a copy of a real notes workspace.

## License

MIT
