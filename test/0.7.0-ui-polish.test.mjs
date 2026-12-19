// 0.7.0 UI polish, driven through the real client parts in a VM:
//  1. ForwardsSection: a late finally from the previous device must never
//     decrement / clear the new device's loading state (empty-state flash);
//  2. ForwardsSection: a new device whose load already finished must not stay
//     "loading" because the previous device still has a manual refresh pending.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { setImmediate as settle } from 'node:timers/promises'

const part = (name) => readFileSync(new URL(`../lib/client/${name}.js`, import.meta.url), 'utf8')

function nodes(value) {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (!value || typeof value !== 'object' || !value.props) return []
  return [value, ...nodes(value.children), ...nodes(value.props.action)]
}
const findAll = (tree, type) => nodes(tree).filter((node) => node.type === type || node.type?.name === type)
const classesOf = (node) => String(node.props?.className || '').split(/\s+/u).filter(Boolean)
const hasClass = (tree, name) => nodes(tree).some((node) => classesOf(node).includes(name))
const textOf = (tree) => JSON.stringify(tree)

// Minimal hook runtime for the real ForwardsSection: state/ref cells and
// memoised callbacks survive re-renders, effects commit after each render and
// re-run only when their deps change (as React does).
function forwardsHarness(lang = 'zh') {
  const DICT = { zh: {}, en: {} }
  const requests = []
  const slots = []
  let cursor = 0
  let pending = []
  const ctx = {
    DICT,
    t(key, vars) {
      let text = DICT[lang][key] ?? key
      if (vars) {
        for (const [name, value] of Object.entries(vars)) {
          text = text.replaceAll(`{${name}}`, () => String(value))
        }
      }
      return text
    },
    h(type, props = {}, ...children) { return { type, props: props || {}, children } },
    api(method, path) {
      const deferred = Promise.withResolvers()
      requests.push({ method, path, ...deferred })
      return deferred.promise
    },
    errorMessage: (error) => String(error?.message || error),
    useState(initial) {
      const cell = slots[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
    },
    useRef(initial) { return slots[cursor++] ??= { current: initial } },
    useCallback(fn, deps) {
      const cell = slots[cursor++] ??= {}
      if (!cell.deps || !deps || deps.length !== cell.deps.length ||
        deps.some((value, index) => value !== cell.deps[index])) {
        cell.deps = deps ? [...deps] : deps
        cell.value = fn
      }
      return cell.value
    },
    useEffect(fn, deps) {
      const cell = slots[cursor++] ??= {}
      const changed = !cell.deps || !deps || deps.length !== cell.deps.length ||
        deps.some((value, index) => value !== cell.deps[index])
      if (!changed) return
      pending.push(() => {
        if (typeof cell.cleanup === 'function') cell.cleanup()
        cell.deps = deps ? [...deps] : deps
        cell.cleanup = fn()
      })
    },
    useVisibility: () => true,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    document: { addEventListener() {}, removeEventListener() {} }
  }
  for (const name of ['Btn', 'Icon', 'Spinner', 'EmptyState', 'ErrorRow', 'Check', 'Field', 'Input', 'StateDot', 'Tag', 'Modal', 'Select']) {
    ctx[name] = name
  }
  const { ForwardsSection } = runInNewContext(`${part('65-forward-pane')}\n;({ ForwardsSection })`, ctx)
  const render = (props) => {
    cursor = 0
    pending = []
    const tree = ForwardsSection(props)
    for (const run of pending.splice(0)) run()
    return tree
  }
  return { DICT, requests, render }
}

const host = (id, name = id) => ({ id, name, connState: 'stopped' })
const rowFor = (id, label) => ({
  id,
  direction: 'local',
  state: 'stopped',
  localPort: 8080,
  remotePort: 80,
  remoteHost: '127.0.0.1',
  label
})

test('65: a late finally from the previous device cannot clear the new device loading', async () => {
  const ui = forwardsHarness('zh')
  const a = host('host-a', 'A')
  const b = host('host-b', 'B')
  ui.render({ host: a, workspaces: [] })
  assert.equal(ui.requests.length, 1)
  assert.match(ui.requests[0].path, /hostId=host-a/u)

  // Close the first device and open another while the first device's initial
  // load is still in flight.
  ui.render({ host: null, workspaces: [] })
  ui.render({ host: b, workspaces: [] })
  assert.equal(ui.requests.length, 2)
  assert.match(ui.requests[1].path, /hostId=host-b/u)

  // The old device's request settles late and fails.
  ui.requests[0].reject(new Error('host-a offline'))
  await settle()
  let tree = ui.render({ host: b, workspaces: [] })
  assert.equal(findAll(tree, 'EmptyState').length, 0, 'the new device must not flash the empty state while its own load is pending')
  assert.equal(findAll(tree, 'ErrorRow').length, 0, 'the old device failure must not surface on the new device')
  assert.ok(hasClass(tree, 'sshR-ports-loading'), 'the new device keeps its loading indicator')
  assert.equal(textOf(tree).includes('host-a offline'), false, 'the old device error text must not leak')

  // The new device's own response then fills the list normally.
  ui.requests[1].resolve({ forwards: [rowFor('f-b', 'B web')] })
  await settle()
  tree = ui.render({ host: b, workspaces: [] })
  assert.equal(findAll(tree, 'EmptyState').length, 0)
  assert.equal(hasClass(tree, 'sshR-ports-loading'), false)
  assert.ok(findAll(tree, 'ForwardRule').some((node) => node.props.row.label === 'B web'), 'the new device rows render')
})

test('65: a finished load on the new device is not kept loading by the previous device pending refresh', async () => {
  const ui = forwardsHarness('zh')
  const a = host('host-a', 'A')
  const b = host('host-b', 'B')
  ui.render({ host: a, workspaces: [] })
  ui.render({ host: b, workspaces: [] })
  assert.equal(ui.requests.length, 2)
  const refreshLabel = ui.DICT.zh['forwards.refresh']
  const refreshButton = (tree) => findAll(tree, 'Btn').find((node) => node.props['aria-label'] === refreshLabel)

  // The new device answers first, while the old device's request is still open.
  ui.requests[1].resolve({ forwards: [rowFor('f-b', 'B web')] })
  await settle()
  let tree = ui.render({ host: b, workspaces: [] })
  let button = refreshButton(tree)
  assert.ok(button, 'the refresh button is rendered')
  assert.equal(button.props.loading, false, 'the completed load must not leave the refresh button spinning')
  assert.equal(button.props.disabled, false, 'the refresh button is usable again')
  assert.ok(findAll(tree, 'ForwardRule').some((node) => node.props.row.label === 'B web'))

  // The old device answers much later: its rows and its finally must be ignored.
  ui.requests[0].resolve({ forwards: [rowFor('f-a', 'A web')] })
  await settle()
  tree = ui.render({ host: b, workspaces: [] })
  button = refreshButton(tree)
  assert.equal(button.props.loading, false)
  assert.equal(button.props.disabled, false)
  assert.deepEqual(findAll(tree, 'ForwardRule').map((node) => node.props.row.label), ['B web'],
    'the previous device rows must never be applied to the new one')
})
