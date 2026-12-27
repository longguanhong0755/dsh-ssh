import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { posixShellCommand } from '../lib/util.js'

test('posixShellCommand pins remote scripts to /bin/sh (issue #4)', () => {
  const command = posixShellCommand("lock_status=@@ACQUIRED@@; printf '%s\\n' \"$lock_status\"")
  assert.match(command, /^exec \/bin\/sh -c '/u)
  // Executing the wrapper through a shell proves the quoting round-trips and
  // the script runs under sh semantics, not the login shell's.
  const out = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' })
  assert.equal(out, '@@ACQUIRED@@\n')
})

test('posixShellCommand quotes embedded single quotes safely', () => {
  const command = posixShellCommand("printf '%s' \"it's fine\"")
  const out = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' })
  assert.equal(out, "it's fine")
})
