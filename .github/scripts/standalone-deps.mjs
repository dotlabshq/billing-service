#!/usr/bin/env node
// Make a package.json installable outside the private baseworks-ts monorepo.
//
// In the monorepo, @baseworks/* siblings are `workspace:` dependencies and the
// one lockfile is the root's. This public repo has neither, so CI and the
// release workflow rewrite the specs the way `pnpm publish` would, but against
// what is on npm instead of the (invisible) workspace:
//
//   workspace:*  workspace:^  workspace:~   ->  the latest published version, exact
//                                               (pnpm publishes workspace:* as the exact version)
//   workspace:^1.2.3  workspace:~1.2.3      ->  ^1.2.3, ~1.2.3
//   a private, unpublished package          ->  removed (only @baseworks/tsconfig, a devDependency)
//   --local name=path                       ->  file:path (a package that lives in this repo)
//
// In the monorepo every @baseworks/* resolves to ONE version, the workspace's.
// Published @baseworks packages pin their siblings exactly as of their own
// release (e.g. @baseworks/sdk 0.1.2 pins @baseworks/foldbase 0.1.1), so a
// plain install pulls stale duplicates. The script therefore also writes npm
// `overrides` that pin every @baseworks/* reachable from the rewritten deps to
// its latest published version, the closest thing to the workspace (a direct
// dependency: the newest version its own range allows).
//
// --no-overrides leaves `overrides` out: for the manifest that gets published.
//
// Usage: node .github/scripts/standalone-deps.mjs <package.json> [--local @scope/name=./rel/path ...] [--no-overrides]
// The file is rewritten in place; run it on a CI checkout, never commit the result.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const PRIVATE = new Set(['@baseworks/tsconfig'])
const FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

const [file, ...rest] = process.argv.slice(2)
if (!file) {
  console.error('usage: standalone-deps.mjs <package.json> [--local name=path ...]')
  process.exit(2)
}
const local = new Map()
const overrides = !rest.includes('--no-overrides')
for (let i = 0; i < rest.length; i++) {
  if (rest[i] !== '--local') continue
  const [name, path] = rest[++i].split('=')
  local.set(name, path)
}

const view = (name, field) =>
  JSON.parse(execFileSync('npm', ['view', name, field, '--json'], { encoding: 'utf8' }) || 'null')
const latest = new Map()
const published = (name) => {
  if (!latest.has(name)) latest.set(name, view(name, 'version'))
  return latest.get(name)
}

const pkg = JSON.parse(readFileSync(file, 'utf8'))
for (const field of FIELDS) {
  const deps = pkg[field]
  if (!deps) continue
  for (const [name, spec] of Object.entries(deps)) {
    if (!spec.startsWith('workspace:')) continue
    const range = spec.slice('workspace:'.length)
    let next
    if (local.has(name)) next = `file:${local.get(name)}`
    else if (PRIVATE.has(name)) next = null
    else if (['*', '^', '~'].includes(range)) next = published(name)
    else next = range
    if (next === null) delete deps[name]
    else deps[name] = next
    console.log(`${file}: ${field}.${name} ${spec} -> ${next ?? '(removed)'}`)
  }
}
// Every @baseworks/* reachable from the published ones, at its latest version.
const queue = Object.values(pkg)
  .filter((v) => v && typeof v === 'object')
  .flatMap((deps) => Object.entries(deps))
  .filter(([name, spec]) => name.startsWith('@baseworks/') && !String(spec).startsWith('file:'))
  .map(([name]) => name)
const seen = new Set()
while (queue.length) {
  const name = queue.shift()
  if (seen.has(name) || local.has(name) || PRIVATE.has(name)) continue
  seen.add(name)
  const deps = view(`${name}@${published(name)}`, 'dependencies') ?? {}
  queue.push(...Object.keys(deps).filter((d) => d.startsWith('@baseworks/')))
}
if (overrides && seen.size) {
  pkg.overrides = { ...pkg.overrides }
  // npm refuses an override that differs from a direct dependency's spec (and
  // npm 10 crashes on `$name` references), so a direct @baseworks dependency is
  // pinned to the same exact version on both sides: the newest one its range allows.
  for (const name of [...seen].sort()) {
    const field = ['dependencies', 'devDependencies', 'optionalDependencies'].find((f) => pkg[f]?.[name])
    if (field) {
      const spec = pkg[field][name]
      const matching = [view(`${name}@${spec}`, 'version')].flat()
      pkg[field][name] = matching[matching.length - 1]
    }
    pkg.overrides[name] = field ? pkg[field][name] : published(name)
  }
  console.log(`${file}: overrides ${JSON.stringify(pkg.overrides)}`)
}
writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n')
