# Changelog

All notable changes to `dsh-evergreen`.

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
