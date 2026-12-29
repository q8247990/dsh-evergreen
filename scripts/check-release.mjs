#!/usr/bin/env node
// Preflight for a dsh-evergreen release, and post-publish verification.
//
//   node scripts/check-release.mjs            # before `npm publish`
//   node scripts/check-release.mjs --verify   # after `npm publish` + `release:stamp`
//
// The checks are cross-file: package.json, market/index.json, locale/*.json and
// the files whitelist have to agree, or the market card, the detail page or the
// install spec will silently disagree with the published package.

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const verify = process.argv.includes('--verify')
const offline = process.argv.includes('--offline')

const problems = []
const warnings = []
const passed = []
const err = (m) => problems.push(m)
const warn = (m) => warnings.push(m)
const ok = (m) => passed.push(m)

const read = (rel) => readFileSync(join(root, rel), 'utf8')
const json = (rel) => {
  try {
    return JSON.parse(read(rel))
  } catch (e) {
    err(`${rel}: ${e.message}`)
    return undefined
  }
}

const pkg = json('package.json')
if (!pkg) finish()

const market = json('market/index.json')
if (market) {
  try {
    parseMarketIndex(market, 'https://q8247990.github.io/dsh-evergreen/index.json')
    ok('market/index.json passes @deepseek-ai/dsh-plugin-market-index')
  } catch (error) {
    err(`market/index.json does not pass the DSH index validator: ${error instanceof Error ? error.message : String(error)}`)
  }
}
const files = Array.isArray(pkg.files) ? pkg.files.map((f) => String(f).replace(/^\.\//, '').replace(/\/$/, '')) : []

// A whitelist entry covers itself and everything below it, like npm does.
const covered = (rel) => files.some((f) => rel === f || rel.startsWith(`${f}/`))

const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const parse = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v)
  if (!m) return undefined
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] }
}
const cmp = (a, b) => {
  const x = parse(a)
  const y = parse(b)
  if (!x || !y) return 0
  for (const k of ['major', 'minor', 'patch']) if (x[k] !== y[k]) return x[k] - y[k]
  if (x.pre === y.pre) return 0
  if (!x.pre) return 1
  if (!y.pre) return -1
  const xs = x.pre.split('.')
  const ys = y.pre.split('.')
  for (let i = 0; i < Math.max(xs.length, ys.length); i += 1) {
    if (xs[i] === ys[i]) continue
    if (xs[i] === undefined) return -1
    if (ys[i] === undefined) return 1
    const nx = /^\d+$/.test(xs[i])
    const ny = /^\d+$/.test(ys[i])
    if (nx && ny) return Number(xs[i]) - Number(ys[i])
    if (nx !== ny) return nx ? -1 : 1
    return xs[i] < ys[i] ? -1 : 1
  }
  return 0
}

// ---- package.json ----------------------------------------------------------

if (!semver.test(pkg.version ?? '')) err(`package.json version is not SemVer: ${pkg.version}`)
else ok(`package.json version ${pkg.version}`)

if (pkg.name !== 'dsh-evergreen') err(`package.json name changed: ${pkg.name}`)
if (!pkg.license) warn('package.json has no license field')
if (!pkg.author) warn('package.json has no author field')

const engines = pkg.engines ?? {}
if (!engines.dsh) err('package.json engines.dsh is missing (the market filters by it)')
if (!engines.node) warn('package.json engines.node is missing')

const patchRel = pkg.dsh?.bundle?.patch
if (!patchRel) err('package.json dsh.bundle.patch is missing (the package is not installable)')
else {
  const patchPath = String(patchRel).replace(/^\.\//, '')
  if (!existsSync(join(root, patchPath))) err(`dsh.bundle.patch points at a missing file: ${patchPath}`)
  else {
    const patch = read(patchPath)
    if (!patch.includes(`name: ${pkg.name}`)) err(`${patchPath} never names ${pkg.name}`)
    else ok(`${patchPath} inserts ${pkg.name}`)
    if (!covered(patchPath)) err(`${patchPath} is not in package.json "files" (install would break)`)
  }
}

if (!Array.isArray(pkg.files) || pkg.files.length === 0) err('package.json "files" is empty')
for (const required of [
  'lib',
  'locale',
  'cordis.patch.yml',
  'icon.svg',
  'MARKET.md',
  'MARKET.zh.md',
  'README.md',
  'README.zh.md',
  'LICENSE',
]) {
  if (!covered(required)) err(`package.json "files" does not ship ${required}`)
}
// docs/ are maintainer records (specs, plans, audits) — the installed package must not carry them.
if (covered('docs')) err('package.json "files" ships docs/ — maintainer docs must not be packaged')
if (existsSync(join(root, 'lib'))) ok('lib/ is built')
else warn('lib/ is missing: run `pnpm build` (prepack does it for publish, but tests need it)')
for (const entry of ['main', 'exports']) {
  let value = entry === 'main' ? pkg.main : pkg.exports?.['.']
  if (value && typeof value === 'object') value = value.default ?? value.types ?? value.import
  const rel = typeof value === 'string' ? value.replace(/^\.\//, '') : undefined
  if (!rel) err(`package.json ${entry} is missing`)
  else if (!existsSync(join(root, rel))) err(`package.json ${entry} points at a missing file: ${rel}`)
  else if (!covered(rel)) err(`package.json ${entry} ${rel} is not in "files"`)
}

// ---- market/index.json -----------------------------------------------------

let list = []
if (market) {
  if (market.format !== 1) err(`market/index.json format must be 1, got ${market.format}`)
  if (!market.title?.en) err('market/index.json title.en is required')
  if (!Array.isArray(market.plugins) || market.plugins.length !== 1) {
    err(`market/index.json must list exactly this plugin, got ${market.plugins?.length} entries`)
  }
  list = Array.isArray(market.plugins) ? market.plugins : []
  const plugin = list.find((p) => p?.name === pkg.name)
  if (!plugin) err(`market/index.json does not list ${pkg.name}`)
  if (plugin) {
    if (plugin.author !== pkg.author) warn(`index author "${plugin.author}" != package.json author "${pkg.author}"`)
    if (!plugin.homepage) warn('index homepage is empty: the detail page has no home link')
    if (!plugin.repository?.url) warn('index repository is empty: the detail page has no source link')
    for (const [key, value] of [
      ['homepage', plugin.homepage],
      ['repository.url', plugin.repository?.url],
    ]) {
      if (value && !/^https?:\/\//.test(value)) err(`index ${key} must be an absolute http(s) URL: ${value}`)
    }

    if (typeof plugin.icon === 'string' && !/^data:/.test(plugin.icon) && !/^https?:/.test(plugin.icon)) {
      const iconPath = join(root, 'market', plugin.icon)
      if (!existsSync(iconPath)) err(`index icon is missing on disk: market/${plugin.icon}`)
      else {
        const size = statSync(iconPath).size
        if (size > 512 * 1024) warn(`market icon is ${Math.round(size / 1024)} KiB (over 512 KiB)`)
        ok(`index icon market/${plugin.icon} (${Math.round(size / 1024)} KiB)`)
      }
    } else if (typeof plugin.icon === 'string' && /^https?:/.test(plugin.icon)) {
      warn('index icon is an absolute URL: relative icons only resolve for a JSON index source')
    }

    const versions = Array.isArray(plugin.versions) ? plugin.versions : []
    if (versions.length === 0) err('index lists no versions')
    const seen = new Set()
    const now = Math.floor(Date.now() / 1000)
    for (const v of versions) {
      if (!semver.test(v?.version ?? '')) err(`index version is not SemVer: ${v?.version}`)
      if (seen.has(v?.version)) err(`index lists ${v?.version} twice`)
      seen.add(v?.version)
      if (!Number.isInteger(v?.publishTimestamp)) err(`index ${v?.version}: publishTimestamp must be integer Unix seconds`)
      else if (v.publishTimestamp === 0) {
        if (verify) err(`index ${v.version}: publishTimestamp is still the placeholder; run \`pnpm release:stamp\``)
        else warn(`index ${v.version}: publishTimestamp is a placeholder that \`pnpm release:stamp\` fills after publish`)
      } else if (v.publishTimestamp < 1_700_000_000 || v.publishTimestamp > now + 86_400) {
        err(`index ${v.version}: publishTimestamp ${v.publishTimestamp} is not a real publish time`)
      }
      if (v?.source?.type === 'npm') {
        if (v.source.registry !== undefined && !/^https?:\/\//.test(v.source.registry)) {
          err(`index ${v.version}: source.registry must be an http(s) URL`)
        }
        const declared = v.engines?.dsh
        if (!declared) warn(`index ${v.version}: engines.dsh is missing (install skips the version check)`)
        else if (!/[<>=~^]/.test(declared)) err(`index ${v.version}: engines.dsh "${declared}" is not a SemVer range`)
        // Only the version being released has to match package.json. An older entry states what
        // *that* build needs, and re-tuning engines today must not retroactively rewrite it:
        // 0.1.x–0.2.0 gate tools through `ctx.tools.register(tool, { when })`, which DSH 0.3
        // removed, so their real window ends before 0.3; 0.2.1 onwards needs AgentToolRegistry.
        else if (v.version === pkg.version && declared !== engines.dsh) err(`index ${v.version}: engines.dsh "${declared}" != package.json "${engines.dsh}"`)
      } else if (v?.source?.type === 'git') {
        if (!/^https:\/\//.test(v.source.url ?? '')) err(`index ${v.version}: git source.url must be https`)
        if (!/^[0-9a-f]{40}$/.test(v.source.commit ?? '')) err(`index ${v.version}: git source.commit must be a 40-hex SHA`)
      } else {
        err(`index ${v.version}: source.type must be npm or git`)
      }
    }
    if (versions.length > 0) {
      const newest = [...versions].map((v) => v.version).sort(cmp).at(-1)
      const current = versions.find((v) => v.version === pkg.version)
      if (!current) {
        if (verify) err(`index does not list ${pkg.version}: run \`pnpm release:stamp\` after publishing`)
        else warn(`index does not list ${pkg.version} yet: publish, then run \`pnpm release:stamp\``)
      }
      if (cmp(newest, pkg.version) > 0) err(`index newest version ${newest} is ahead of package.json ${pkg.version}`)
      if (current && !verify) ok(`index lists ${pkg.version}`)
    }

    // The long description the market detail page reads.
    const detailFile = (lang) => {
      const rel = `locale/${lang}.json`
      if (!covered(rel)) err(`${rel} is not in "files": the detail page loses its ${lang} text`)
      if (!existsSync(join(root, rel))) {
        err(`${rel} does not exist`)
        return
      }
      const locale = json(rel)
      const detail = locale?.meta?.detail
      if (typeof detail !== 'string' || detail.length === 0) {
        err(`${rel} has no meta.detail`)
        return
      }
      const docPath = join(root, detail)
      if (!existsSync(docPath)) {
        err(`${rel} meta.detail points at a missing file: ${detail}`)
        return
      }
      const size = statSync(docPath).size
      if (size > 1024 * 1024) err(`${detail} is ${size} bytes; the detail document limit is 1 MiB`)
      if (!covered(detail)) err(`${detail} is not in "files": the detail page has no document`)
      else ok(`${rel} -> ${detail} (${Math.round(size / 1024)} KiB)`)
    }
    detailFile('en')
    detailFile('zh')
  }
}

// Relative links and images render as plain text on the market detail page.
for (const doc of ['MARKET.md', 'MARKET.zh.md']) {
  if (!existsSync(join(root, doc))) continue
  const text = read(doc)
  const links = [...text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)/g)].map((m) => m[1])
  const relative = links.filter((href) => !/^(https?:|mailto:|#)/.test(href))
  if (relative.length > 0) warn(`${doc} has relative links that the detail page cannot open: ${relative.join(', ')}`)
}

// ---- repo state ------------------------------------------------------------

try {
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()
  if (dirty) {
    const count = dirty.split('\n').length
    if (verify) warn(`${count} uncommitted path(s): the published package does not match any tag`)
    else warn(`${count} uncommitted path(s): commit before tagging the release`)
  } else ok('git working tree is clean')
  // eslint-disable-next-line no-unused-vars
} catch {
  warn('not a git checkout: cannot check the working tree or the tag')
}

if (verify && !offline) {
  const npm = (args) => execFileSync('npm', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  let times
  try {
    times = JSON.parse(npm(['view', pkg.name, 'time', '--json']))
  } catch (e) {
    err(`${pkg.name} is not on npm yet (npm view failed). Publish first.`)
  }
  if (times) {
    const published = times[pkg.version]
    if (!published) err(`npm has no ${pkg.name}@${pkg.version}`)
    else {
      const at = Math.floor(new Date(published).getTime() / 1000)
      const current = list[0]?.versions?.find((v) => v.version === pkg.version)
      if (!current) {
        // already reported above
      } else if (Math.abs(current.publishTimestamp - at) > 120) {
        err(`index publishTimestamp ${current.publishTimestamp} != npm ${at} (${published}); run \`pnpm release:stamp\``)
      } else ok(`index publishTimestamp matches npm (${published})`)
    }
  }
  // Each listed version mirrors what that tarball declares, not what today's package.json says:
  // DSH filters by the index entry and then checks the package itself at install, so an entry that
  // is stricter or looser than the published `engines.dsh` is a claim the package does not make.
  // docs/user/guide/plugin-market.md: 「`engines.dsh` 应与包自身的 `engines.dsh` 一致」.
  // A version whose real support window ended (an old `{ when }` build on DSH 0.3+) is retired by
  // `npm deprecate`, which the index generator honours — not by narrowing the index entry here.
  for (const v of list[0]?.versions ?? []) {
    if (v?.source?.type !== 'npm') continue
    // `npm view <name> --json` folds versions into an array, so ask for one version's engines.
    let theirs
    try {
      const got = JSON.parse(npm(['view', `${pkg.name}@${v.version}`, 'engines', '--json']))
      theirs = typeof got?.dsh === 'string' ? got.dsh : undefined
    } catch {
      warn(`cannot read ${pkg.name}@${v.version} from npm: engines.dsh not compared`)
      continue
    }
    if (!theirs) warn(`npm's ${v.version} declares no engines.dsh: cannot compare (install falls back to its peer ranges)`)
    else if (!v.engines?.dsh) err(`index ${v.version}: engines.dsh is missing while npm's package declares "${theirs}"`)
    else if (v.engines.dsh !== theirs) err(`index ${v.version}: engines.dsh "${v.engines.dsh}" != npm's published "${theirs}"`)
    else ok(`index ${v.version}: engines.dsh matches the published package ("${theirs}")`)
  }
  try {
    const tag = execFileSync('git', ['tag', '-l', `v${pkg.version}`], { cwd: root, encoding: 'utf8' }).trim()
    if (!tag) warn(`no tag v${pkg.version} yet: \`git tag v${pkg.version} && git push --tags\``)
    else ok(`tag ${tag} exists`)
  } catch {}
}

finish()

function finish() {
  for (const line of passed) console.log(`  ok    ${line}`)
  for (const line of warnings) console.log(`  warn  ${line}`)
  for (const line of problems) console.log(`  FAIL  ${line}`)
  const mode = verify ? 'verify' : 'preflight'
  if (problems.length > 0) {
    console.error(`\n${mode}: ${problems.length} problem(s), ${warnings.length} warning(s)`)
    process.exit(1)
  }
  console.log(`\n${mode}: no problems, ${warnings.length} warning(s)`)
}
