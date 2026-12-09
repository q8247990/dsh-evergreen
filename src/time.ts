/** Local time formatting shared by indexes, proposals, and history lines. */

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/** `20261210-005201` — stable, sortable, filename-safe. */
export function stamp(date: Date = new Date()): string {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** `2026-12-10 00:52` — human-facing. */
export function humanTime(date: Date = new Date()): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + ` ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** `11:07` — for one-line freshness hints. */
export function clock(epochMs: number): string {
  const date = new Date(epochMs)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}
