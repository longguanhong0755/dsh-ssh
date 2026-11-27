// `npm run check`: syntax-check every shipped module without a test run.
//
// The sources live in nested folders (`lib/bridge/*.js`), so the walk is
// recursive; a top-level-only list silently skips every file an edit can break.
//
// `lib/client/*.js` holds the hand-written parts of the browser script: they are
// plain slices of the single `lib/client.js` the host loads, so one part on its
// own is an unterminated expression by design. The generated bundle
// (`lib/client.js`) is parsed here instead — a broken part cannot survive
// `npm run build:client` + this check.
//
// Parts are not only unparsable alone, their first line is also stripped at
// build time (`// part: <name> -- <concern>`, AGENTS.md §2). A missing or
// misspelled header therefore leaves the bundle byte-identical and no other
// gate notices, so the header format is checked here, before the parse walk.
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const PART_DIRS = new Set([join('lib', 'client')])
const PART_HEADER = /^\/\/ part: \S+ -- .+/u

function checkPartHeaders(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    console.error(`check: cannot read ${dir} — run this from the package root`)
    process.exit(1)
  }
  const parts = entries
    .filter((entry) => entry.isFile() && /\.js$/u.test(entry.name))
    .map((entry) => entry.name)
    .sort()
  if (parts.length === 0) {
    console.error(`check: no parts found in ${dir} — run this from the package root`)
    process.exit(1)
  }
  const bad = []
  for (const name of parts) {
    const text = readFileSync(join(dir, name), 'utf8')
    const eol = text.search(/\r?\n/u)
    const first = eol === -1 ? text : text.slice(0, eol)
    if (!PART_HEADER.test(first)) bad.push({ name, first })
  }
  if (bad.length > 0) {
    for (const { name, first } of bad) {
      console.error(`check: lib/client/${name}: first line must be "// part: <name> -- <concern>"; got: ${JSON.stringify(first)}`)
    }
    console.error(`check: ${bad.length} part(s) with a missing or malformed \`// part:\` header`)
    process.exit(1)
  }
}

let checked = 0
function walk(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    // A missing root is a mistake in the caller, not a pass: see the guard below.
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.') || PART_DIRS.has(path)) continue
      walk(path)
      continue
    }
    if (!/\.(?:m?js)$/u.test(entry.name)) continue
    execFileSync(process.execPath, ['--check', path], { stdio: 'inherit' })
    checked += 1
  }
}

checkPartHeaders(join('lib', 'client'))
for (const dir of ['lib', 'bin', 'scripts']) walk(dir)
if (checked === 0) {
  console.error('check: no files found — run this from the package root')
  process.exit(1)
}
console.log(`check: ${checked} file(s) parsed`)
