// Exercise the real panel parts with controlled /hosts/info completions. No Host or SSH.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as settle } from 'node:timers/promises'
import vm from 'node:vm'

const source = ['50-panel-store', '51-panel-list', '53-device-detail', '58-onboarding']
  .map(name => readFileSync(new URL(`../lib/client/${name}.js`, import.meta.url), 'utf8')).join('\n')
const host = id => ({ id, name: id, kind: 'ssh' })
const answer = (id, message) => ({ host: { ...host(id), hostname: `info-${id}` }, logs: [{ message }] })
const failure = { message: 'connection failed', code: 'ssh-connect-failed', hint: 'check network' }

// Inspect component arguments, including EmptyState's action slot.
function nodes(value) {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (!value?.props) return []
  return [value, ...nodes(value.children), ...nodes(value.props.action)]
}
function find(tree, type) {
  return nodes(tree).find(n => n.type === type || n.type.name === type)?.props
}

function harness(language = 'zh') {
  const requests = []
  const DICT = { zh: {}, en: {} }
  const controls = 'Btn Icon IconBtn Input Select ScrollArea ErrorRow EmptyState Spinner StateDot Tag'
  let slots, cursor, pending
  let focus = 0
  const ctx = {
    ...Object.fromEntries(controls.split(' ').map(name => [name, name])),
    ServiceSection: function ServiceSection() {},
    DICT, t: key => DICT[language][key] || key,
    document: {},
    h(type, props = {}, ...children) {
      if (props?.tabIndex === -1 && props.ref) props.ref.current = { focus() { focus++ } }
      return { type, props: props || {}, children }
    },
    useState(initial) {
      const cell = slots[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
    },
    useRef(initial) { return slots[cursor++] ??= { current: initial } },
    useCallback: fn => fn,
    useEffect(fn, deps) {
      const cell = slots[cursor++] ??= {}
      if (cell.deps && deps.every((v, i) => v === cell.deps[i])) return
      pending.push(() => { cell.cleanup?.(); cell.deps = deps; cell.cleanup = fn() })
    },
    api(method, path) {
      const request = Promise.withResolvers()
      requests.push({ ...request, method, path })
      return request.promise
    }
  }
  const parts = vm.runInNewContext(`(() => {${source}\nreturn { PanelList, DeviceDetail, DeviceLogs, OnboardingCard, ProjectsSection, panelStore } })()`, ctx)
  const mount = component => {
    const cells = []
    return {
      render(props) { slots = cells; cursor = 0; pending = []; return parts[component](props) },
      commit() { for (const run of pending.splice(0)) run() },
      unmount() { for (const cell of cells) cell.cleanup?.() }
    }
  }
  return { mount, requests, store: parts.panelStore, focus: () => focus }
}

for (const language of ['zh', 'en']) {
  test(`${language}: one create, one import, dismissible guidance, next step after save`, () => {
    const { mount } = harness(language)
    const actions = { onCreate() {}, onImport() {}, onDismissOnboarding() {} }
    const list = mount('PanelList')
    const snapshot = { data: { hosts: [], workspaces: [], settings: {} } }
    const guideText = language === 'zh' ? /DSH.*新建工作区.*设备.*文件夹/u : /DSH.*new workspace.*device.*folder/iu
    for (const onboarded of [false, true]) {
      snapshot.data.settings.onboarded = onboarded
      const page = list.render({ ...actions, snapshot })
      const card = find(page, 'OnboardingCard')
      assert.equal(Boolean(card), !onboarded)
      const guide = card && mount('OnboardingCard').render(card)
      const rendered = nodes([page, guide])
      const count = action => rendered.filter(n => n.props.onClick === action).length
      assert.equal(count(actions.onCreate), 1)
      assert.equal(count(actions.onImport), 1)
      assert.equal(count(actions.onDismissOnboarding), onboarded ? 0 : 1)
      if (guide) assert.match(JSON.stringify(guide), guideText)
    }
    snapshot.data = { ...snapshot.data, hosts: [host('a')] }
    assert.match(JSON.stringify(list.render({ ...actions, snapshot })), guideText)
    assert.match(find(mount('ProjectsSection').render({ host: host('a') }), 'EmptyState').hint, guideText)
    snapshot.data = { ...snapshot.data, workspaces: [{ id: 'w', hostId: 'a' }] }
    assert.doesNotMatch(JSON.stringify(list.render({ ...actions, snapshot })), guideText)
  })
}

test('two surfaces share only concurrent requests and unmount independently', async () => {
  const { mount, requests } = harness()
  const a = mount('DeviceDetail'), b = mount('DeviceDetail')
  a.render({ hostId: 'a/b' }); a.commit()
  b.render({ hostId: 'a/b' }); b.commit()
  assert.deepEqual(requests.map(r => r.path), ['/ssh-remote/hosts/info?id=a%2Fb'])
  a.unmount()
  requests[0].resolve(answer('a/b', 'shared'))
  await settle()
  assert.equal(find(b.render({ hostId: 'a/b' }), 'DeviceLogs').info.logs[0].message, 'shared')
  const c = mount('DeviceDetail')
  c.render({ hostId: 'a/b' }); c.commit()
  assert.equal(requests.length, 2, 'a new visit must fetch again')
  requests[1].reject(failure)
  await settle()
  const error = find(c.render({ hostId: 'a/b' }), 'ErrorRow')
  assert.equal(error.message, failure.message, 'first failure must replace the spinner')
  assert.equal(typeof error.onRetry, 'function')
  error.onRetry()
  c.render({ hostId: 'a/b' }); c.commit()
  assert.equal(requests.filter(r => r.path.includes('/hosts/info')).length, 3)
})

test('refresh keeps header and logs, reports failures outside disclosure, and preserves focus', async () => {
  const { mount, requests, store, focus } = harness()
  const detail = mount('DeviceDetail')
  const props = { hostId: 'a' }
  store.navigate({ deviceId: 'a' })
  detail.render(props); detail.commit()
  requests[0].resolve(answer('a', 'previous'))
  await settle()
  const first = detail.render(props)
  assert.equal(focus(), 1)
  find(first, 'ServiceSection').onChanged()
  detail.render(props); detail.commit()
  const busy = detail.render(props)
  assert.equal(find(busy, 'DeviceHeader')?.host.hostname, 'info-a')
  assert.equal(find(busy, 'DeviceLogs').info.logs[0].message, 'previous')
  requests.find(r => r.path.endsWith('/overview')).resolve({ hosts: [host('a')] })
  requests.filter(r => r.path.includes('/hosts/info'))[1].reject(failure)
  await settle()
  const stale = detail.render(props)
  const logs = mount('DeviceLogs').render(find(stale, 'DeviceLogs'))
  assert.equal(logs.children.find(child => child?.type === 'ErrorRow')?.props.code, failure.code)
  assert.match(find(logs, 'ErrorRow').detail, /上次/u)
  assert.match(JSON.stringify(logs), /previous/u)
  assert.equal(find(stale, 'DeviceHeader').host.hostname, 'info-a')
  find(logs, 'ErrorRow').onRetry()
  detail.render(props); detail.commit()
  requests.filter(r => r.path.includes('/hosts/info'))[2].resolve(answer('a', 'fresh'))
  await settle()
  const fresh = detail.render(props)
  assert.equal(find(fresh, 'DeviceLogs').info.error, null)
  assert.equal(find(fresh, 'DeviceLogs').info.logs[0].message, 'fresh')
  assert.equal(focus(), 1)
})

test('two devices refresh independently and a failed overview keeps the active header', async () => {
  const { mount, requests } = harness()
  const a = mount('DeviceDetail'), b = mount('DeviceDetail')
  a.render({ hostId: 'a' }); a.commit()
  b.render({ hostId: 'b' }); b.commit()
  requests[1].resolve(answer('b', 'second'))
  requests[0].resolve(answer('a', 'first'))
  await settle()
  const initial = a.render({ hostId: 'a' })
  assert.equal(find(initial, 'DeviceLogs').info.logs[0].message, 'first')
  assert.equal(find(b.render({ hostId: 'b' }), 'DeviceLogs').info.logs[0].message, 'second')
  find(initial, 'IconBtn').onClick()
  a.render({ hostId: 'a' }); a.commit()
  requests.find(r => r.path.endsWith('/overview')).reject(failure)
  requests.filter(r => r.path.endsWith('id=a'))[1].resolve(answer('a', 'fresh'))
  await settle()
  const refreshed = a.render({ hostId: 'a' })
  assert.equal(find(refreshed, 'DeviceHeader').host.hostname, 'info-a')
  assert.equal(find(refreshed, 'ErrorRow').code, failure.code)
  assert.equal(find(refreshed, 'DeviceLogs').info.logs[0].message, 'fresh')
})

test('switch hides stale fields on first render and rejects late completions', async () => {
  const { mount, requests } = harness()
  const detail = mount('DeviceDetail')
  detail.render({ hostId: 'a' }); detail.commit()
  requests[0].resolve(answer('a', 'private-a'))
  await settle()
  const page = detail.render({ hostId: 'a' })
  assert.equal(find(detail.render({ hostId: 'b' }), 'DeviceHeader'), undefined, 'no old header before the effect runs')
  find(page, 'ServiceSection').onChanged()
  detail.render({ hostId: 'a' }); detail.commit()
  const early = detail.render({ hostId: 'b' })
  assert.equal(find(early, 'DeviceHeader'), undefined)
  detail.commit()
  requests.find(r => r.path.endsWith('id=b')).resolve(answer('b', 'current-b'))
  await settle()
  requests.filter(r => r.path.endsWith('id=a'))[1].resolve(answer('a', 'late-a'))
  await settle()
  const current = detail.render({ hostId: 'b' })
  assert.equal(find(current, 'DeviceHeader').host.hostname, 'info-b')
  assert.equal(find(current, 'DeviceLogs').info.logs[0].message, 'current-b')
})

test('a probe error inside a successful response keeps the accompanying logs visible', async () => {
  const { mount, requests } = harness()
  const detail = mount('DeviceDetail')
  detail.render({ hostId: 'a' }); detail.commit()
  requests[0].resolve({ ...answer('a', 'diagnostic'), error: 'probe failed' })
  await settle()
  const logs = mount('DeviceLogs').render(find(detail.render({ hostId: 'a' }), 'DeviceLogs'))
  assert.equal(find(logs, 'ErrorRow').message, 'probe failed')
  assert.match(JSON.stringify(logs), /diagnostic/u)
})
