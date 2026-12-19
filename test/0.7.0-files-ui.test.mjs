import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client/84-remote-files.js', import.meta.url), 'utf8')
const flush = () => new Promise((resolve) => setImmediate(resolve))

// Render the real part with persistent hook slots. Effects run after render,
// and only the test can finish a request or trigger an interval tick.
function pane(component = 'RemoteFilePreviewBody') {
  let index, effects, close, address, visible = true, tabId = 'tab-a'
  const slots = [], requests = [], timers = new Set()
  const slot = () => slots[index++] ??= {}
  const changed = (item, deps) => {
    const previous = item.deps
    item.deps = deps
    return !previous || deps.some((v, i) => !Object.is(v, previous[i]))
  }
  const sandbox = {
    DICT: { zh: {}, en: {} }, React: {}, t: (key) => key, fmtBytes: String,
    h: (type, props, ...children) => ({ type: type.name || type, props, children }),
    Btn: 'Btn', Icon: 'Icon', ErrorRow: 'ErrorRow', Modal: 'Modal', TransferQueue: 'TransferQueue',
    TransferUploadPanel: 'TransferUploadPanel',
    runtimeCtx: { get: () => ({ registerCloseHandler: (_, fn) => { close = fn } }) },
    useVisibility: () => visible,
    useRef(initial) {
      const item = slot()
      if (!('current' in item)) item.current = initial
      return item
    },
    useState(initial) {
      const item = slot()
      if (!('value' in item)) item.value = typeof initial === 'function' ? initial() : initial
      return [item.value, (v) => { item.value = typeof v === 'function' ? v(item.value) : v }]
    },
    useMemo(fn, deps) {
      const item = slot()
      if (changed(item, deps)) item.value = fn()
      return item.value
    },
    useCallback: (fn, deps) => sandbox.useMemo(() => fn, deps),
    useEffect(fn, deps) {
      const item = slot()
      if (changed(item, deps)) effects.push({ item, fn })
    },
    setInterval(fn) { timers.add(fn); return fn }, clearInterval: (fn) => timers.delete(fn),
    api(method, url, body) {
      const route = url.split('?')[0].split('/').pop()
      return new Promise((resolve, reject) => requests.push({ method, url, route, body, resolve, reject }))
    }
  }
  const { body, file, dir } = vm.runInNewContext(`${source}\n;({body: ${component}, file: remoteFileAddress, dir: remoteFilesAddress})`, sandbox)
  const go = (host = 'a', path = '/sample') => {
    address = (component === 'RemoteFilesBody' ? dir : file)(host, path)
  }
  go()
  const render = (props = {}) => {
    index = 0
    effects = []
    const result = body({ useTabInfo: () => ({ tab: { id: tabId, contentId: address } }), ...props })
    for (const { item } of effects) item.cleanup?.()
    for (const { item, fn } of effects) item.cleanup = fn()
    return result.children
  }
  const calls = (route) => requests.filter((r) => r.route === route)
  const last = (route) => calls(route).at(-1)
  const head = () => render()[0].props
  const bar = () => render()[1]?.props
  const open = async (editId = 'e1') => {
    render()
    last('hosts').resolve({ hosts: [{ id: 'a', kind: 'ssh' }, { id: 'b', kind: 'ssh' }] })
    await flush()
    head().onEdit()
    if (!editId) return
    last('open-local').resolve({ editId })
    await flush()
    assert.equal(bar().edit.editId, editId)
  }
  return {
    render, calls, last, go, open, head, bar, timers,
    tick: () => timers.forEach((fn) => fn()),
    hide(value) { visible = !value; render() },
    close: (id = tabId) => close('session', { id, contentId: address }),
    unmount: () => slots.forEach((item) => item.cleanup?.())
  }
}

test('编辑状态慢请求跨多次定时、手动刷新和可见性切换，始终只读一次', async () => {
  const app = pane()
  await app.open()
  app.tick(); app.tick(); app.head().onEdit()
  app.hide(true); app.hide(false)
  assert.equal(app.calls('edit-status').length, 1)
  app.last('edit-status').resolve({ state: 'clean' })
  await flush()
  app.tick()
  assert.equal(app.calls('edit-status').length, 2)
  app.unmount()
  assert.equal(app.timers.size, 0)
})

test('已保存的结果不被保存前发出的查询覆盖，保存中暂停定时查询', async () => {
  const app = pane()
  await app.open()
  app.bar().onSave()
  app.tick()
  assert.equal(app.last('upload').body.force, false)
  app.last('upload').resolve({ state: 'saved' })
  await flush()
  app.calls('edit-status')[0].resolve({ state: 'conflict' })
  await flush()
  assert.equal(app.bar().status.state, 'saved')
  assert.equal(app.calls('edit-status').length, 1)
  app.tick()
  assert.equal(app.calls('edit-status').length, 2)
})

test('保存遇到冲突时等待旧查询结束再读最新状态，停止仍需确认', async () => {
  const app = pane()
  await app.open()
  app.bar().onSave()
  app.last('upload').reject({ code: 'file-remote-changed' })
  await flush()
  assert.equal(app.calls('edit-status').length, 1)
  app.last('edit-status').reject(new Error('old read failed'))
  await flush()
  assert.equal(app.calls('edit-status').length, 2)
  app.last('edit-status').resolve({ state: 'conflict', conflict: { localSize: 7 } })
  await flush()
  assert.equal(app.bar().status.conflict.localSize, 7)
  app.bar().onStop()
  assert.equal(app.render()[4].props.open, true)
  assert.equal(app.calls('stop-edit').length, 0)
  assert.equal(app.calls('upload').length, 1)
})

for (const action of ['close', 'unmount', 'switch']) {
  test(`迟到的打开在 ${action} 后只清理对应编辑会话`, async () => {
    const app = pane()
    await app.open(null)
    const old = app.last('open-local')
    if (action === 'switch') {
      app.go('b'); app.render()
      await app.open('new')
    } else app[action]()
    old.resolve({ editId: 'old' })
    await flush()
    assert.deepEqual(app.calls('stop-edit').map((r) => r.body.editId), ['old'])
    if (action === 'switch') assert.equal(app.bar().edit.editId, 'new')
  })
}

test('关闭后不再查询正在保存的编辑，会话只清理一次', async () => {
  const app = pane()
  await app.open()
  app.bar().onSave()
  app.close(); app.unmount()
  app.last('edit-status').resolve({ state: 'clean' })
  app.last('upload').reject(new Error('closed'))
  await flush()
  assert.equal(app.calls('edit-status').length, 1)
  assert.equal(app.calls('stop-edit').length, 1)
})

test('关闭同一文件的另一个标签页不能停止本页编辑', async () => {
  const app = pane()
  await app.open()
  app.close('tab-b')
  assert.equal(app.calls('stop-edit').length, 0)
  app.close()
  assert.equal(app.last('stop-edit').body.editId, 'e1')
})

test('关闭通知早于卸载时，迟到的预览和状态不能更新本页', async () => {
  const app = pane()
  await app.open()
  app.close()
  app.last('preview').resolve({ text: 'after close' })
  app.last('edit-status').resolve({ state: 'conflict' })
  await flush()
  assert.equal(app.bar().status.state, 'clean')
  assert.notEqual(app.render().at(-1).children[0], 'after close')
  app.tick()
  assert.equal(app.calls('edit-status').length, 1)
  app.unmount()
  assert.equal(app.calls('stop-edit').length, 1)
})

test('切换文件时首帧不沿用上一份正文和编辑操作，早先的保存也不覆盖新状态', async () => {
  const app = pane()
  await app.open()
  app.last('preview').resolve({ text: 'old' })
  await flush()
  assert.equal(app.render().at(-1).children[0], 'old')
  const save = app.bar().onSave
  save(); save()
  assert.equal(app.calls('upload').length, 1)
  app.go('a', '/next')
  const frame = app.render()
  assert.notEqual(frame.at(-1).children[0], 'old')
  assert.equal(frame.some((node) => node?.type === 'RemoteFileEditBar'), false)
  await app.open('next')
  app.last('upload').resolve({ state: 'saved' })
  await flush()
  assert.equal(app.bar().status.state, 'clean')
  assert.equal(app.bar().edit.editId, 'next')
})

test('冲突中查询失败保留冲突，放弃本地后旧查询不再生效', async () => {
  const app = pane()
  await app.open()
  app.last('edit-status').resolve({ state: 'conflict', conflict: { localSize: 42 } })
  await flush()
  app.tick()
  app.last('edit-status').reject(new Error('offline'))
  await flush()
  assert.equal(app.bar().status.state, 'conflict')
  app.tick()
  app.bar().onDiscard()
  app.last('discard-local').resolve({ state: 'clean' })
  await flush()
  app.last('edit-status').resolve({ state: 'conflict' })
  await flush()
  assert.equal(app.bar().status.state, 'clean')
  assert.equal(app.calls('upload').length, 0)
})

test('预览换主机后忽略旧正文，查不到新主机类型时隐藏编辑入口', async () => {
  const app = pane()
  app.render()
  const old = app.last('preview')
  app.last('hosts').resolve({ hosts: [{ id: 'a', kind: 'ssh' }] })
  await flush()
  assert.equal(app.head().hostKind, 'ssh')
  app.go('b'); app.render()
  app.last('hosts').reject(new Error('offline'))
  app.last('preview').resolve({ text: 'new' })
  await flush()
  old.resolve({ text: 'old' })
  await flush()
  assert.equal(app.render().at(-1).children[0], 'new')
  assert.equal(app.head().hostKind, '')
})

test('同名目录换主机立即重新读取，旧回包不覆盖，万条目录按 500 项绘制', async () => {
  const app = pane('RemoteFilesBody')
  const rows = () => app.render()[0].children[2].children[0]
  rows()
  const old = app.last('list')
  app.go('b'); rows()
  assert.equal(app.calls('list').length, 2)
  app.last('list').resolve({ entries: Array.from({ length: 10000 }, (_, i) => ({ name: `new-${i}` })) })
  await flush()
  old.reject(new Error('wrong host'))
  await flush()
  const first = rows()
  assert.equal(first.length, 501)
  assert.equal(first[0].props.row.path, '/sample/new-0')
  assert.equal(first, rows())
  first.at(-1).props.onClick()
  assert.equal(rows().length, 1001)
  assert.equal(app.calls('list').length, 2)
  app.go('c')
  assert.equal(rows()[0].props.key, 'loading:/sample')
  app.last('list').resolve({ entries: [{ name: 'third' }] })
  await flush()
  assert.equal(rows()[0].props.row.path, '/sample/third')
})

test('收起后再展开冲突差异，只展示第二次点击对应的结果', async () => {
  const app = pane('RemoteFileConflictSummary')
  const card = () => app.render({ edit: { editId: 'e' }, conflict: {} })
  const toggle = () => card()[3].children[0].props.onClick()
  toggle(); toggle(); toggle()
  const [old, current] = app.calls('conflict-diff')
  current.resolve({ lines: ['new'] })
  await flush()
  old.reject(new Error('old'))
  await flush()
  assert.equal(card()[4].props.state, 'ready')
  assert.equal(card()[4].props.data.lines[0], 'new')
})
