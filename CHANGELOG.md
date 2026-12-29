# Changelog

All notable changes to `dsh-evergreen`.

## 0.2.2 — 2026-12-29

> 0.2.1 was prepared (`chore: prepare 0.2.1 release`) but never published, so its notes are folded
> here rather than shipped as an empty version. Before this release, the newest published version
> was 0.2.0.

### Added

- **Workspace activation by opt-in, said in one sentence.** A workspace records knowledge only after
  it is activated there. Two tools are always available — `evergreen_status` (read-only: not
  activated / activated with N areas, N documents, pending proposals, whether a tidy-up task exists /
  deactivated with the reason) and `evergreen_activate` (`enabled`, optional `note`) — and everything
  else registers only where the workspace is activated. The record is
  `.dsh-evergreen/activation.json`: it travels with the repository, `cat` shows the state, and it is
  not a profile setting. Design record: [docs/SCOPE.md](docs/SCOPE.md).

### Changed

- **An unactivated workspace is untouched.** No area tools, no write gate, no hints, no history,
  no change record, and nothing written to disk — which is what makes the default posture safe in
  an ordinary code repository. In an activated workspace the gate still turns uncovered writes into
  proposals, because that is exactly what activation asks for.
- **Deactivating now retracts the plugin's own output.** The generated `AGENTS.local.md` moves to
  `.dsh-evergreen/AGENTS.local.md.disabled` and comes back on activation; a hand-written
  `AGENTS.local.md` is never moved in either direction. The workspace's dream task is paused rather
  than continuing to wake, and resumed on activation. Activation also rebuilds the list from the
  registry, so a folder that arrived from elsewhere gets a current overlay.
- The on-disk layout gains `.dsh-evergreen/activation.json` and, while deactivated,
  `.dsh-evergreen/AGENTS.local.md.disabled`. Neither is a knowledge file: they never enter the change
  record, the dream's work list, or any area's coverage.
- **The gating became real, and with it the floor rose.** DSH 0.3 removed the
  `ctx.tools.register(tool, { when })` overload, and a newer host does not reject the extra argument:
  it drops the condition. On 0.3 and 0.4 that meant every area tool stayed visible in a workspace
  where the plugin had no business acting — 「unactivated is untouched」 held for the hooks and not for
  the tool list. Registration goes through `AgentToolRegistry` now, the supported shape: the visible
  list is applied when an Agent is created, whenever the activation record changes, and once at load.
  This is why the release is a minor and not a patch — **0.2.2 requires DSH 0.3.0-rc.1 or newer**,
  stated as `engines.dsh: ">=0.3.0-rc.1"` and matching the `@deepseek-ai/dsh*` peer ranges.
- **DSH 0.4 workspace identity and working-directory semantics are now explicit.** The state root
  follows the DSH workspace's default environment (falling back to the Session header cwd when no
  workspace registry exists), while relative file paths resolve against the Session's effective
  working directory. A 0.4 dream target now names its workspace with `create.workspaceId`; a legacy
  not-yet-delivered `create.cwd` target is rewritten, and an already-created ungrouped dream Session
  is attached when possible. A workspace's Sessions now share one `.dsh-evergreen/` even when their
  original project directories differ.
- **Tool interception no longer depends only on tool names.** `str_replace_editor` is recognized and
  replayable, and tools the name gate does not know are caught through `fs/write-intent`,
  `fs/edit-intent`, and `fs/delete-intent` before they mutate an uncovered path.
- **Tools registered after load reach live Agents.** `evergreen_dream` and `evergreen_teams` are
  mounted from optional service injections; a successful registration now revalidates the per-Agent
  visible list, and disposal removes the name again.
- **Proposal replay is guarded against stale and ambiguous targets.** A proposal records the target
  state it was written against, refuses a changed target, and an `edit` replay now requires a unique
  match unless `replace_all` was requested. `str_replace_editor` proposals replay `create`,
  `str_replace`, and `insert`.
- The package manifest now exposes `types`, declares `dsh.manifestVersion`, lists
  `@deepseek-ai/dsh-agent` as a peer, and uses DSH's Node range. `locale/*.json` carries localized
  `meta.title` and `meta.description` for the Plugins page.
- **Upgrade checks are enforced.** `pnpm test` now builds first, CI runs the suite against both
  DSH 0.3.0-rc.1 and 0.4.0-rc.1, and `release:check` validates `market/index.json` with
  `@deepseek-ai/dsh-plugin-market-index` before looking at the cross-file rules.

### Deprecated

- `dsh-evergreen@0.1.0`, `0.1.1`, and `0.2.0` should be marked deprecated on npm: on DSH 0.3+ those
  builds silently lose the tool-list gating described just above. Marking them deprecated is a
  separate authenticated registry operation and has **not** been applied yet (as of 2026-12-29); the
  exact commands are in [docs/PUBLISH.md](docs/PUBLISH.md). They remain installable and still work on
  hosts older than 0.3, so the market index keeps listing them with the ranges their own packages
  declare.

### Removed

- `enabledWorkspaces`, `disabledWorkspaces`, and the deprecated `workspaces` no longer decide where
  the plugin acts; only `activation.json` does. They remain in the schema as read-once-and-deprecated
  so existing profiles still load, and leave in a later minor. There is no second place this is
  remembered: "never on this machine" is the Plugins page's switch for this bundle, and a read-only
  workspace cannot be activated — the tool says so instead of writing somewhere else.

### Upgrade notes

- **The import is lazy and per workspace, and it needs evidence of real use.** On first access, a
  workspace the old policy enabled **and** that shows local use — our generated `AGENTS.local.md`, a
  `dream.json`, a `changes.jsonl`, or a parked overlay — is written
  `{ "enabled": true, "note": "从旧版配置自动迁移（这里本来就在生效）" }` and keeps working unchanged.
- Committed knowledge alone (`domains.json` plus `docs/`) is deliberately **not** evidence: that is a
  project being shared or copied, and it stays unactivated. `evergreen_status` reports that it found
  N areas there and how to take them on, so nothing looks empty by mistake.
- A workspace that never wrote anything is now unactivated — say the one sentence to start it, or run
  `evergreen_status` anywhere to see where it stands.
- A deactivated workspace no longer injects `AGENTS.local.md`; the plugin moves it aside itself now.
  Remove that file by hand only if it was not generated by the plugin.
- One deliberate rough edge, stated because it is the only behavioural surprise left: an **empty**
  list is read as "no scope was configured", because the config layer materialises an omitted array
  as `[]` and treating that as "none" would silence every installation that never set the keys. So a
   profile that wrote `enabledWorkspaces: []` on purpose will find workspaces with local use
   activated; one sentence stops them, and `evergreen_status` names the state anywhere.

### Fixed

- **`engines.dsh` was an upper bound in disguise.** `"^0.3.0-rc.1"` reads `>=0.3.0-rc.1 <0.4.0.0`, so
  a DSH 0.4 host refused to install a bundle written against the 0.3 API that 0.4 still provides —
  `dsh plugin add` failed with `incompatible-version` and rolled the profile back. Written as an open
  floor now. A range is a claim about capability, not about which version was current when the code
  was written: check the API you import, then set the floor, and leave the ceiling out unless a break
  is known.
- **The index restated today's range for every version.** The pre-release check required *all* listed
  versions to equal the current `package.json`, while the index generator only ever writes the entry it
  is stamping — so tuning `engines.dsh` forced a hand edit that rewrote what 0.1.0–0.2.0 claim, and
  those claims were false in both directions (they need an older floor and an older ceiling). The check
  now compares the entry being released against `package.json`, requires any other entry to be a valid
  range, and in `--verify` compares every listed version against what npm holds for that exact version.
  That last part is the spec's rule (「`engines.dsh` 应与包自身的 `engines.dsh` 一致」), and no offline
  check can substitute for it: `parseMarketIndex` validates the document, not the packages behind it.
- The market index declares and fills the recommended sort keys, `github_stars` and
  `npm_weekly_downloads` (npm's `last-week` window), so the Discover tab can order by them. These are
  point-in-time readings; refresh them with the index generator, or before a release.

## 0.2.0 — 2026-12-18

### Added

- **Explicit workspace activation.** `enabledWorkspaces` lists the workspaces the plugin acts in
  (`["*"]` means every workspace, `[]` means none); `disabledWorkspaces` excludes workspaces and
  wins when both lists name one. The deprecated `workspaces` key keeps its old meaning.
- **One dream session per workspace.** The dream task now uses the `new_once` destination: the
  first delivery creates its session, and every later delivery continues in it. `evergreen_dream`
  migrates an existing `new` task once.
- **Activity wakes the dream.** After a covered write succeeds, the plugin waits a quiet period
  (`quietMinutes`, default 30) and wakes the dream only when the workspace change record still has
  unreported knowledge work. The standing task is a weekly fallback (default 168 hours).
  `events: false` restores purely periodic runs.
- **`evergreen_dream_check`.** Read-only `ask` answers whether a tidy-up is due and why; `start`
  records the change-record baseline and returns the work list; `end` clears it. Writing
  `dreams.md` also ends the run.
- **Durable change record.** `.dsh-evergreen/changes.jsonl` projects DSH's per-turn file changes
  down to knowledge files; `.dsh-evergreen/dream-ledger.json` stores the dream's cursor.
- Expanded discovery metadata (npm keywords, GitHub topics, and marketplace labels/keywords).

### Changed

- The default dream schedule is weekly because activity now drives consolidation.
- The marketplace copy reflects the activity-triggered tidy-up and the shared context/project
  memory fit.

### Upgrade notes

- Call `evergreen_dream` once after upgrading to migrate an existing dream task from `new` to
  `new_once`; otherwise that task keeps creating a fresh session per run.
- Prefer `enabledWorkspaces` / `disabledWorkspaces` over `workspaces`. Existing `workspaces`
  values keep working, including the old empty-list-means-all rule.

## 0.1.1 — 2026-12-14

### Changed

- Stopped packaging maintainer documentation in the npm tarball; `0.1.0` remains installable.
- Stamped the marketplace index with the `0.1.0` publish time.

## 0.1.0 — 2026-12-12

### Added

- Initial public release: named Markdown areas, reviewable out-of-area writes, history lines,
  freshness hints, and the scheduled dream tidy-up.
