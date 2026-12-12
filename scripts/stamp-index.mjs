#!/usr/bin/env node
// Record the published version in market/index.json, using npm's own publish
// time as `publishTimestamp`. Run it after `npm publish`, before deploying
// `market/` to the host that serves the index.
//
//   node scripts/stamp-index.mjs [--version X.Y.Z] [--time <unix>] [--dry-run]
//
// `--time` exists for a re-upload on a machine without npm access. It never
// invents a value by itself: a wrong timestamp breaks the "published" sort.

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args[i + 1]
}
const dryRun = args.includes('--dry-run')

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = flag('--version') ?? pkg.version
const indexPath = join(root, 'market', 'index.json')
const index = JSON.parse(readFileSync(indexPath, 'utf8'))

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) fail(`not a SemVer version: ${version}`)
if (version !== pkg.version && !flag('--version')) fail('internal: version mismatch')

const plugin = index.plugins?.find((p) => p?.name === pkg.name)
if (!plugin) fail(`market/index.json does not list ${pkg.name}`)

const timeArg = flag('--time')
const timestamp = timeArg !== undefined ? Number(timeArg) : npmPublishTime(version)

function npmPublishTime(v) {
  let times
  try {
    times = JSON.parse(execFileSync('npm', ['view', pkg.name, 'time', '--json'], { encoding: 'utf8' }))
  } catch {
    fail(`npm cannot read ${pkg.name} yet: publish ${v} first, or pass --time <unix> after checking npm`)
  }
  if (!times[v]) fail(`npm has no ${pkg.name}@${v}: publish it first`)
  return Math.floor(new Date(times[v]).getTime() / 1000)
}

if (!Number.isInteger(timestamp) || timestamp < 1_700_000_000) fail(`implausible publishTimestamp: ${timestamp}`)

const enginesDsh = pkg.engines?.dsh
if (!enginesDsh) fail('package.json engines.dsh is missing')

const entry = {
  version,
  publishTimestamp: timestamp,
  source: { type: 'npm' },
  engines: { dsh: enginesDsh },
}

plugin.versions = Array.isArray(plugin.versions) ? plugin.versions : []
const existing = plugin.versions.findIndex((v) => v.version === version)
if (existing === -1) plugin.versions.push(entry)
else plugin.versions[existing] = { ...plugin.versions[existing], ...entry }

plugin.versions.sort((a, b) => compare(b.version, a.version))

if (!plugin.homepage && pkg.homepage) plugin.homepage = pkg.homepage
if (!plugin.repository && pkg.repository?.url) plugin.repository = { url: pkg.repository.url }
if (pkg.repository?.directory) plugin.repository.directory = pkg.repository.directory

const next = `${JSON.stringify(index, null, 2)}\n`
if (dryRun) {
  console.log(JSON.stringify({ plugin: { ...plugin, versions: plugin.versions }, }, null, 2))
  process.exit(0)
}
writeFileSync(indexPath, next)
console.log(`market/index.json: ${version} @ ${new Date(timestamp * 1000).toISOString()} (${plugin.versions.length} version(s))`)

function compare(a, b) {
  const pa = parse(a)
  const pb = parse(b)
  for (const k of ['major', 'minor', 'patch']) if (pa[k] !== pb[k]) return pa[k] - pb[k]
  if (pa.pre === pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  return pa.pre < pb.pre ? -1 : pa.pre > pb.pre ? 1 : 0
}

function parse(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v)
  if (!m) fail(`not a SemVer version: ${v}`)
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] }
}

function fail(message) {
  console.error(`stamp-index: ${message}`)
  process.exit(1)
}
