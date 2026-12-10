/** Filename-safe label for a domain name; non-ASCII names keep their script. */

import { createHash } from 'node:crypto'

export function historyLabel(name: string): string {
  const sanitized = name.replace(/[\\/:*?"<>|]/g, '-').trim() || 'area'
  if (sanitized === name) return sanitized
  return `${sanitized}-${createHash('sha1').update(name).digest('hex').slice(0, 6)}`
}
