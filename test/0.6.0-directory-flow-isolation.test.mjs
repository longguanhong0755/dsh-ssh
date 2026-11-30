import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'lib', 'client', '90-apply.js'), 'utf8')

function directoryFlowRegistration() {
  const match = source.match(/for \(const slot of \[([\s\S]*?)\]\) \{([\s\S]*?)\n      \}/u)
  assert.ok(match, '90-apply.js must retain the explicit SSH directory-flow registration')
  const slots = [...match[1].matchAll(/'([^']+)'/gu)].map((entry) => entry[1])
  return { slots, body: match[2] }
}

test('the DSH conversation hero directory flow is left to the native DSH picker', () => {
  const { slots } = directoryFlowRegistration()
  assert.ok(
    !slots.includes('conversation.hero.workspace.directoryFlow'),
    'dsh-ssh must not register over the conversation hero picker; keep that flow native to DSH',
  )
})

test('the SSH sidebar keeps its custom directory flow', () => {
  const { slots, body } = directoryFlowRegistration()
  assert.ok(slots.includes('sidebar.workspaces.directoryFlow'), 'the SSH workspace sidebar still needs its custom flow')
  assert.match(body, /id:\s*'ssh-remote'/u)
  assert.match(body, /priority:\s*-100/u)
  assert.match(body, /DirectoryFlow\)/u)
})
