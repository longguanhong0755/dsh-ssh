// AUTO-GENERATED from lib/credentials.js by scripts/vendor-packages.mjs - do not edit by hand.
// Credentials documents written by the local app can be newer than the dsh
// build installed remotely. Its credentials-local parser wants `version: 1` as
// a number, and it understands API-key records plus grant records (verified on
// the 0.2.1-rc.5 through 0.3.0-rc.5 builds). The remote
// DeepSeek account provider reads its `deepseek-account-platform/default` and
// `/device` grants from `records`, so dropping every grant makes authenticated
// turns fail with ACCOUNT_SIGN_IN_REQUIRED. When syncing, model keys stay in
// `refs`, API-key records stay, DeepSeek account grants stay, and local-only
// browser-session / client-connection grants are dropped so this machine's
// browser credentials never travel to the remote.

const REMOTE_RECORD_KINDS = new Set(['api-key'])
// Only the account provider's namespace is allowed to contribute grant
// records. An unrelated grant (browser-session, client-connection, ...) is a
// local login, not something the remote runtime should hold.
const REMOTE_ACCOUNT_GRANT_PREFIX = 'deepseek-account-platform/'

function topLevelKey(line) {
  const match = /^([A-Za-z_][\w.-]*)\s*:/u.exec(line)
  return match ? match[1] : null
}

function indentOf(line) {
  return /^\s*/u.exec(line)[0].length
}

function recordKind(lines) {
  for (const line of lines) {
    const match = /^\s+kind\s*:\s*(.+?)\s*$/u.exec(line)
    if (match) return match[1].replace(/^["']|["']$/gu, '')
  }
  return ''
}

function recordKey(lines) {
  const match = /^\s+("[^"]*"|'[^']*'|[^:\s][^:]*?)\s*:/u.exec(lines[0] || '')
  return match ? match[1].replace(/^["']|["']$/gu, '').trim() : ''
}

function recordAllowed(entry) {
  const kind = recordKind(entry)
  if (REMOTE_RECORD_KINDS.has(kind)) return true
  return kind === 'grant' && recordKey(entry).startsWith(REMOTE_ACCOUNT_GRANT_PREFIX)
}

// Split a records section into entries (one per child key) and keep only the
// records the remote may hold: API keys and DeepSeek account grants. Returns
// the surviving lines plus the number of dropped entries so the caller can
// tell the user what was left behind.
function filterRecords(body) {
  const indents = body.filter((line) => line.trim() !== '').map(indentOf)
  if (indents.length === 0) return { lines: body, dropped: 0 }
  const entryIndent = Math.min(...indents)
  const preamble = []
  const entries = []
  let current = null
  for (const line of body) {
    const startsEntry = line.trim() !== '' && indentOf(line) === entryIndent
    if (startsEntry) {
      if (current) entries.push(current)
      current = [line]
    } else if (current) {
      current.push(line)
    } else {
      preamble.push(line)
    }
  }
  if (current) entries.push(current)
  const kept = [...preamble]
  let dropped = 0
  for (const entry of entries) {
    if (recordAllowed(entry)) kept.push(...entry)
    else dropped += 1
  }
  return { lines: kept, dropped }
}

export function prepareRemoteCredentials(text) {
  const source = String(text ?? '')
  if (source.trim() === '') return { text: source, droppedRecords: 0 }
  const sections = []
  let current = { key: null, lines: [] }
  for (const line of source.split('\n')) {
    const key = topLevelKey(line)
    if (key) {
      sections.push(current)
      current = { key, lines: [line] }
    } else {
      current.lines.push(line)
    }
  }
  sections.push(current)

  const out = []
  let droppedRecords = 0
  for (const section of sections) {
    if (section.key === 'version') {
      const header = section.lines[0]
      // A quoted scalar is valid YAML but this build compares the parsed value
      // with the number 1, so `version: "1"` is rejected.
      out.push(/^version\s*:\s*(["'])1\1\s*$/u.test(header) ? 'version: 1' : header)
      out.push(...section.lines.slice(1))
      continue
    }
    if (section.key !== 'records') {
      out.push(...section.lines)
      continue
    }
    const filtered = filterRecords(section.lines.slice(1))
    droppedRecords += filtered.dropped
    if (filtered.lines.join('').trim() === '') continue
    out.push(section.lines[0], ...filtered.lines)
  }
  return { text: out.join('\n'), droppedRecords }
}
