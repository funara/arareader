/**
 * Dependency license gate: every shipped npm dependency (both non-dev
 * dependencies in package-lock.json and runtime packages reachable from
 * apps/desktop/src, apps/pdf/src, and packages/<pkg>/src, plus Electron itself)
 * must carry a license from the permissive allowlist, so a copyleft dependency
 * cannot slip into a release.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUILTIN = new Set(builtinModules)

const ALLOWED = new Set([
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  '0BSD',
  'BlueOak-1.0.0',
  'CC0-1.0',
  'CC-BY-4.0',
  'Zlib',
  'Unlicense',
  'Python-2.0',
  'Unicode-3.0',
  'OFL-1.1',
])

/** Packages whose published package.json lacks a license field; license
 * verified manually against the LICENSE file shipped in the package. */
const EXCEPTIONS = {
  'qrcode-generator': 'MIT',
}

/** Minimal SPDX expression check: OR passes if any branch is allowed,
 * AND requires every branch, WITH falls back to the base license. */
function isAllowed(expr) {
  let s = expr.trim()
  while (s.startsWith('(') && s.endsWith(')')) {
    const inner = s.slice(1, -1)
    let depth = 0
    let balanced = true
    for (const ch of inner) {
      if (ch === '(') depth++
      else if (ch === ')') depth--
      if (depth < 0) balanced = false
    }
    if (!balanced || depth !== 0) break
    s = inner.trim()
  }
  const splitTop = (sep) => {
    const parts = []
    let depth = 0
    let start = 0
    for (let i = 0; i <= s.length - sep.length; i++) {
      if (s[i] === '(') depth++
      else if (s[i] === ')') depth--
      else if (depth === 0 && s.startsWith(sep, i)) {
        parts.push(s.slice(start, i))
        start = i + sep.length
        i += sep.length - 1
      }
    }
    parts.push(s.slice(start))
    return parts
  }
  const orParts = splitTop(' OR ')
  if (orParts.length > 1) return orParts.some(isAllowed)
  const andParts = splitTop(' AND ')
  if (andParts.length > 1) return andParts.every(isAllowed)
  // legacy "A/B" dual-license shorthand
  const slashParts = s.includes('/') ? s.split('/') : [s]
  if (slashParts.length > 1) return slashParts.some(isAllowed)
  const withParts = s.split(' WITH ')
  return ALLOWED.has(withParts[0].trim())
}

const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))

const SRC_DIRS = [
  'apps/desktop/src',
  'apps/pdf/src',
  ...readdirSync(join(ROOT, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `packages/${entry.name}/src`),
]
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/
const SKIP_DIR = /^(node_modules|out|dist|release|tests|__tests__|target)$/
const SPECIFIER = /(?<![.\w])(?:from|import|require)\s*\(?\s*['"]([^'"\n]+)['"]/g

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIR.test(entry.name)) walkFiles(join(dir, entry.name), out)
    } else if (CODE_EXT.test(entry.name)) {
      out.push(join(dir, entry.name))
    }
  }
  return out
}

function bareName(spec) {
  if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) return null
  if (spec.startsWith('@arareader/')) return null
  const parts = spec.split('/')
  const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
  if (!name || BUILTIN.has(name) || BUILTIN.has(spec)) return null
  return name
}

const shippedNames = new Set(['electron'])
for (const rel of SRC_DIRS) {
  for (const file of walkFiles(join(ROOT, rel))) {
    const text = readFileSync(file, 'utf8')
    SPECIFIER.lastIndex = 0
    let match
    while ((match = SPECIFIER.exec(text)) !== null) {
      const name = bareName(match[1])
      if (name) shippedNames.add(name)
    }
  }
}

// Close shippedNames transitively over runtime dependencies in package-lock.json
const byName = new Map()
for (const [lockPath, info] of Object.entries(lock.packages)) {
  const idx = lockPath.lastIndexOf('node_modules/')
  if (idx === -1 || info.link) continue
  const name = lockPath.slice(idx + 'node_modules/'.length)
  if (!byName.has(name)) byName.set(name, [])
  byName.get(name).push([lockPath, info])
}

const queue = [...shippedNames]
const seenShipped = new Set(shippedNames)
while (queue.length > 0) {
  const name = queue.pop()
  for (const [, info] of byName.get(name) ?? []) {
    for (const dep of Object.keys(info.dependencies ?? {})) {
      if (!seenShipped.has(dep)) {
        seenShipped.add(dep)
        queue.push(dep)
      }
    }
  }
}

const violations = []
const checked = new Set()

for (const [path, info] of Object.entries(lock.packages)) {
  const idx = path.lastIndexOf('node_modules/')
  if (idx === -1 || info.link) continue // workspace roots / links
  const name = path.slice(idx + 'node_modules/'.length)
  if (info.dev && !seenShipped.has(name)) continue
  const license = info.license || EXCEPTIONS[name]
  const key = `${name}@${info.version ?? ''}`
  if (checked.has(key)) continue
  checked.add(key)
  if (!license) {
    violations.push(`${name}: no license field in lockfile (add to EXCEPTIONS after verifying)`)
  } else if (!isAllowed(license)) {
    violations.push(`${name}: ${license}`)
  }
}

if (violations.length > 0) {
  console.error('Disallowed or unknown licenses in production dependencies:\n')
  for (const v of violations) console.error(`  ${v}`)
  console.error('\nAllowlist lives in tools/check-licenses.mjs.')
  process.exit(1)
}

console.log('All production npm dependency licenses are within the allowlist.')
