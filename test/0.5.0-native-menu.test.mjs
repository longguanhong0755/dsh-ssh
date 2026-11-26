// 0.5.0 M2 (native workspace surface), Stage B: the native workspace context
// menu (spec S.4).
//
// The plugin used to intercept `contextmenu` on every remote row and draw its
// own popover. That fights the native menu: no keyboard path, no native
// positioning, and two different delete/rename actions. The contract now is:
//
// - one `contextMenus.register({ id, target: 'workspace', order, resolve })`
//   contribution, sitting between native rename (100) and open-in-app (200);
// - resolve is synchronous and reads only the /overview row cache -- no SSH;
// - action ids are namespaced so they cannot collide with native rename/delete;
// - the row has no contextmenu listener, no popover and no cloud icon.
//
// The DOM half cannot run in node, so this file pins the pure decisions and the
// source-level contract that ties them to apply().
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const SOURCE = readFileSync(join(here, '..', 'lib', 'client', '86-row-decoration.js'), 'utf8')
const APPLY = readFileSync(join(here, '..', 'lib', 'client', '90-apply.js'), 'utf8')

function extractFunction(source, name) {
  const patterns = [
    new RegExp(`^[ \\t]*function ${name}\\([^)]*\\) \\{`, 'mu'),
    new RegExp(`^[ \\t]*(?:const|let) ${name} = (?:async\\s*)?(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*) => \\{`, 'mu')
  ]
  let match = null
  for (const pattern of patterns) {
    match = pattern.exec(source)
    if (match) break
  }
  assert.ok(match, `missing function ${name}`)
  let index = source.indexOf('{', match.index)
  let depth = 0
  for (; index < source.length; index += 1) {
    const char = source[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        index += 1
        break
      }
    }
  }
  return source.slice(match.index, index)
}

const RUNNING = {
  id: 'ws-demo',
  nativeWorkspaceId: 'native-42',
  nativeHidden: false,
  hostId: 'host-1',
  hostName: 'dev-1',
  remotePath: '/srv/app',
  anchorPath: 'C:\\Users\\Administrator\\.dsh\\ssh-remote\\anchors\\ws-demo',
  status: { state: 'running' },
  pinned: false
}

function createHarness(workspaces = [RUNNING]) {
  const calls = { terminal: [], files: [], copy: [], device: [], pin: [], dialog: [], api: [] }
  const sandbox = {
    rowMeta: {
      workspaces,
      hosts: [{ id: 'host-1', name: 'dev-1', connState: 'ready' }]
    },
    t: (key) => key,
    workspaceStatusView: (workspace) => ({
      online: workspace.status?.state === 'running',
      label: '',
      icon: 'online'
    }),
    openWorkspaceTerminal: (workspace) => { calls.terminal.push(workspace.id) },
    openWorkspaceFiles: (workspace) => { calls.files.push(workspace.id) },
    copyWorkspaceRemotePath: (workspace) => {
      calls.copy.push(workspace.remotePath)
      return Promise.resolve(true)
    },
    openDeviceSettings: (hostId) => { calls.device.push(hostId) },
    startNativeSession: () => true,
    setRowPinned: async (workspace, pinned) => {
      calls.pin.push([workspace.id, pinned])
      return true
    },
    rowDialogFlow: { request: (workspace, mode) => calls.dialog.push([workspace.id, mode]) },
    api: async (...args) => { calls.api.push(args); return {} },
    loadRowMeta: async () => {},
    scheduleRowDecorate: () => {},
    console
  }
  const api = vm.runInNewContext([
    '(function () {',
    "const NATIVE_WORKSPACE_MENU_ID = 'ssh-remote.workspace';",
    extractFunction(SOURCE, 'nativeMenuPathKey'),
    extractFunction(SOURCE, 'nativeMenuWorkspace'),
    extractFunction(SOURCE, 'nativeWorkspaceMenuActions'),
    extractFunction(SOURCE, 'installNativeWorkspaceMenu'),
    'return { nativeMenuPathKey, nativeMenuWorkspace, nativeWorkspaceMenuActions, installNativeWorkspaceMenu };',
    '})()'
  ].join('\n\n'), sandbox)
  return { api, sandbox, calls }
}

test('S.4: the menu is one workspace contribution at order 150', () => {
  const { api } = createHarness()
  const registered = []
  const ctx = {
    contextMenus: {
      register(contribution) {
        registered.push(contribution)
        return () => { registered.push({ disposed: contribution.id }) }
      }
    }
  }
  const dispose = api.installNativeWorkspaceMenu(ctx)
  assert.equal(registered.length, 1)
  const contribution = registered[0]
  assert.equal(contribution.id, 'ssh-remote.workspace')
  assert.equal(contribution.target, 'workspace')
  assert.equal(contribution.order, 150, 'native rename is 100 and open-in-app 200')
  assert.equal(typeof contribution.resolve, 'function')
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(registered[1].disposed, 'ssh-remote.workspace', 'the disposer must unregister the contribution')
})

test('S.4: a running workspace offers every action with namespaced ids', () => {
  const { api } = createHarness()
  const actions = api.nativeWorkspaceMenuActions({ workspaceId: 'native-42', path: 'C:\\wrong\\anchor', displayTitle: 'wrong' })
  assert.deepEqual(Array.from(actions, (action) => action.id), [
    'sshRemote.openTerminal',
    'sshRemote.newTask',
    'sshRemote.files',
    'sshRemote.deviceSettings',
    'sshRemote.copyPath',
    'sshRemote.rename',
    'sshRemote.pin',
    'sshRemote.hide',
    'sshRemote.delete'
  ])
  for (const action of actions) {
    assert.equal(typeof action.label, 'string')
    assert.ok(action.label.length > 0)
    assert.ok(!String(action.label).includes('anchors'), 'no anchor path may reach a label')
    assert.ok(!String(action.label).includes('native-42'), 'no native id may reach a label')
  }
  const del = actions.find((action) => action.id === 'sshRemote.delete')
  assert.equal(del.danger, true)
  assert.equal(del.separatorBefore, true)
  const device = actions.find((action) => action.id === 'sshRemote.deviceSettings')
  assert.equal(device.separatorBefore, true, 'the live group is separated from the management group')
  const terminal = actions.find((action) => action.id === 'sshRemote.openTerminal')
  assert.equal(actions[0], terminal)
})

test('S.4: an offline workspace hides the live-only actions', () => {
  const offline = { ...RUNNING, status: { state: 'stopped' } }
  const { api } = createHarness([offline])
  const actions = api.nativeWorkspaceMenuActions({ workspaceId: 'native-42', path: '' })
  assert.deepEqual(Array.from(actions, (action) => action.id), [
    'sshRemote.deviceSettings',
    'sshRemote.copyPath',
    'sshRemote.rename',
    'sshRemote.pin',
    'sshRemote.hide',
    'sshRemote.delete'
  ])
  assert.equal(actions.find((action) => action.id === 'sshRemote.deviceSettings').separatorBefore, false)
})

test('S.4: resolve matches by native id first and by path only as a fallback', () => {
  const { api } = createHarness()
  // Native id wins even when the supplied path belongs to another row.
  const byId = api.nativeWorkspaceMenuActions({ workspaceId: 'native-42', path: 'C:\\elsewhere' })
  assert.ok(byId.length > 0)
  // Unknown native id: the anchor path fallback finds the same row.
  const byPath = api.nativeWorkspaceMenuActions({
    workspaceId: 'native-gone',
    path: 'c:\\users\\administrator\\.dsh\\ssh-remote\\anchors\\ws-demo\\'
  })
  assert.ok(byPath.length > 0)
  // A path that is not an anchor of this row resolves nothing.
  assert.equal(api.nativeWorkspaceMenuActions({ workspaceId: 'native-gone', path: 'C:\\\\other' }).length, 0)
})

test('S.4: resolve is cache-only; copy uses the remote path, never the anchor', async () => {
  const { api, calls } = createHarness()
  const actions = api.nativeWorkspaceMenuActions({ workspaceId: 'native-42', path: '' })
  assert.equal(calls.api.length, 0, 'opening the menu must not call the plugin host')
  const copy = actions.find((action) => action.id === 'sshRemote.copyPath')
  await copy.run()
  assert.deepEqual(calls.copy, ['/srv/app'])
  assert.ok(!calls.copy[0].includes('anchors'))
  // Only an explicit action may hit the API.
  const hide = actions.find((action) => action.id === 'sshRemote.hide')
  await hide.run()
  assert.equal(calls.api.length, 1)
  assert.deepEqual(calls.api[0].slice(0, 2), ['POST', '/ssh-remote/workspaces/action'])
})

test('S.4: rename and delete open the plugin dialogs, not a self-drawn menu', () => {
  const { api, calls } = createHarness()
  const actions = api.nativeWorkspaceMenuActions({ workspaceId: 'native-42', path: '' })
  actions.find((action) => action.id === 'sshRemote.rename').run()
  actions.find((action) => action.id === 'sshRemote.delete').run()
  assert.deepEqual(calls.dialog, [['ws-demo', 'rename'], ['ws-demo', 'remove']])
})

test('S.4: the row no longer intercepts contextmenu or draws a popover', () => {
  assert.ok(!SOURCE.includes('addEventListener(\'contextmenu\''), 'no row contextmenu listener')
  assert.ok(!SOURCE.includes('rowMenuFlow'), 'the old row menu flow is gone')
  assert.ok(!SOURCE.includes('dsh-ssh-row-menu'), 'the old popover markup is gone')
  assert.ok(!SOURCE.includes('cloudIcon'), 'the cloud icon is gone')
  assert.ok(!SOURCE.includes("classList.add('dsh-ssh-cloud-slot')"), 'the folder-icon hide hook is gone')
  assert.ok(SOURCE.includes("svg[data-dsh-ssh-cloud]')?.remove()"), 'a live update removes the old cloud node')
  assert.ok(!APPLY.includes('RemoteRowMenu'), 'apply no longer mounts the old row menu')
  assert.ok(APPLY.includes('ctx.effect(() => installNativeWorkspaceMenu(ctx)'), 'apply must register the native menu in an effect')
})

test('S.4: a missing contextMenus service degrades without breaking apply', () => {
  const { api } = createHarness()
  const dispose = api.installNativeWorkspaceMenu({ get: () => null })
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
})
