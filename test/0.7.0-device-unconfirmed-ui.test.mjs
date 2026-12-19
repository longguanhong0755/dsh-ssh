// 0.7.0 audit follow-ups (UI half), driven through the real client parts in a VM:
//  1. a service job whose outcome is `unconfirmed` must surface the poller's
//     warning like a failure instead of falling through to the success branch;
//  2. the retry button's copy must name what the Host actually retries
//     (failed AND unconfirmed workspaces), in both languages;
//  3. the split packages must re-read the saved language preference on every
//     lookup instead of caching it at module load.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { setImmediate as settle } from 'node:timers/promises'

const part = (name) => readFileSync(new URL(`../lib/client/${name}.js`, import.meta.url), 'utf8')
const pkgPart = (pkg, name) => readFileSync(new URL(`../packages/${pkg}/client/${name}`, import.meta.url), 'utf8')

function nodes(value) {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (!value || typeof value !== 'object' || !value.props) return []
  return [value, ...nodes(value.children)]
}
const findAll = (tree, type) => nodes(tree).filter((node) => node.type === type)
const hasStatus = (tree) => findAll(tree, 'div').some((node) => node.props.role === 'status')

// Minimal hook runtime for the real ServiceSection: state cells survive
// re-renders, useJob hands us the completion callback the component registered.
function serviceHarness(lang = 'zh') {
  const DICT = { zh: {}, en: {} }
  const cells = []
  const requests = []
  let cursor = 0
  let onDone = null
  let lastProps = {}
  // What the real useJob would return right now: a running snapshot plus the
  // transient `job.lookupFailed` sentence while a lookup is being retried.
  let live = { job: null, error: '' }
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
    useState(initial) {
      const index = cursor++
      cells[index] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [cells[index].value, (next) => { cells[index].value = typeof next === 'function' ? next(cells[index].value) : next }]
    },
    useJob(jobId, done) { onDone = done; return live },
    api: async (method, path, body) => { requests.push({ method, path, body }); return { jobId: 'job-1' } },
    fmtRelative: () => '',
    document: {}
  }
  for (const name of ['Btn', 'Modal', 'ErrorRow', 'StateDot', 'Spinner', 'Tag', 'DiagnosticsDialog']) ctx[name] = name
  const { ServiceSection } = runInNewContext(`${part('45-device-ops')}\n;({ ServiceSection })`, ctx)
  const render = (props) => { lastProps = props; cursor = 0; return ServiceSection(props) }
  return {
    DICT,
    requests,
    render,
    // Simulate the poller's transient state without waiting on real timers.
    setLive(next) { live = { job: null, error: '', ...(next || {}) } },
    // Drive the real UI: click Restart, confirm, let the POST resolve, so the
    // component's own jobId state points at the job whose callback we hold.
    async startRestart(props) {
      let tree = render(props)
      findAll(tree, 'Btn')[0].props.onClick()
      tree = render(props)
      const modal = findAll(tree, 'Modal')[0]
      assert.ok(modal, 'the restart button must open its confirm dialog')
      modal.props.footer.find((button) => button.props.kind === 'primary').props.onClick()
      await settle()
      return render(props)
    },
    // Complete the polled job with a given snapshot, then re-render.
    finish(snapshot) {
      assert.equal(typeof onDone, 'function', 'ServiceSection must subscribe through useJob')
      onDone(snapshot)
      return render(lastProps)
    }
  }
}

test('45: an unconfirmed service job shows finished.error and keeps its outcome', async () => {
  let changed = 0
  const props = {
    host: { id: 'h1', name: 'box', serviceState: 'running', runtimeVersion: '0.7.0' },
    workspaces: [],
    onChanged: () => { changed += 1 }
  }
  const ui = serviceHarness('zh')
  ui.DICT.zh['common.unknownError'] = '未知错误'
  let tree = await ui.startRestart(props)
  assert.ok(hasStatus(tree), 'jobId should be running after the POST result')
  const warning = '无法确认任务状态（连续多次查询失败）。请不要重复执行该操作，先检查设备和项目状态。'
  const outcome = {
    op: 'restart',
    items: [{ workspaceId: 'w1', name: 'proj', state: 'failed', phase: 'start', error: 'boom' }],
    retryWorkspaceIds: ['w1']
  }
  // What the real poller hands to onDone when it gives up: state unconfirmed,
  // the warning in `error`, and no errorCode/errorHint.
  tree = ui.finish({ state: 'unconfirmed', error: warning, errorResult: outcome })
  const errorRow = findAll(tree, 'ErrorRow')[0]
  assert.ok(errorRow, 'unconfirmed must render ErrorRow instead of taking the success branch')
  assert.equal(errorRow.props.message, warning)
  assert.equal(errorRow.props.code, '')
  assert.equal(errorRow.props.detail, '')
  assert.match(JSON.stringify(findAll(tree, 'pre')), /proj/u, 'the per-workspace outcome must stay visible')
  assert.ok(findAll(tree, 'Btn').some((button) => button.children.includes('job.outcome.retry')), 'a retained failed outcome can still be retried')
  assert.equal(changed, 1, 'onChanged still fires')
  assert.equal(hasStatus(tree), false, 'jobId is cleared')
})

test('45: unconfirmed without an error falls back to common.unknownError; failed keeps code and hint', async () => {
  const props = { host: { id: 'h1', name: 'box', serviceState: 'running' }, workspaces: [], onChanged: () => {} }
  const ui = serviceHarness('en')
  ui.DICT.en['common.unknownError'] = 'Unknown error'
  await ui.startRestart(props)
  let tree = ui.finish({ state: 'unconfirmed' })
  let errorRow = findAll(tree, 'ErrorRow')[0]
  assert.ok(errorRow, 'a bare unconfirmed snapshot is still an error')
  assert.equal(errorRow.props.message, 'Unknown error')
  assert.equal(errorRow.props.code, '')
  assert.equal(errorRow.props.detail, '')

  // The failure path keeps its existing fields.
  const failed = serviceHarness('en')
  await failed.startRestart(props)
  tree = failed.finish({ state: 'failed', error: 'boom', errorCode: 'ssh-connect-failed', errorHint: 'check network' })
  errorRow = findAll(tree, 'ErrorRow')[0]
  assert.ok(errorRow)
  assert.equal(errorRow.props.message, 'boom')
  assert.equal(errorRow.props.code, 'ssh-connect-failed')
  assert.equal(errorRow.props.detail, 'check network')
})

test('45: a succeeded service job still clears the error and shows its result', async () => {
  let changed = 0
  const props = { host: { id: 'h1', name: 'box', serviceState: 'running' }, workspaces: [], onChanged: () => { changed += 1 } }
  const ui = serviceHarness('zh')
  await ui.startRestart(props)
  const result = { op: 'restart', items: [{ workspaceId: 'w1', name: 'proj', state: 'succeeded', phase: 'start', error: '' }], retryWorkspaceIds: [] }
  const tree = ui.finish({ state: 'succeeded', result })
  assert.equal(findAll(tree, 'ErrorRow').length, 0, 'success must not show an error row')
  assert.match(JSON.stringify(findAll(tree, 'pre')), /proj/u)
  assert.equal(changed, 1)
})

test('45: a transient job lookup failure shows the retry hint while running, never as a final error', async () => {
  // The real dictionaries from 40: the poller owns job.lookupFailed, not 45.
  const DICT = { zh: {}, en: {} }
  runInNewContext(`${part('40-background-flow')}\n;({ DICT })`, { DICT, t: (key) => key })
  for (const lang of ['zh', 'en']) {
    const retryText = DICT[lang]['job.lookupFailed']
    assert.equal(typeof retryText, 'string', `job.lookupFailed must exist in ${lang}`)
    const props = {
      host: { id: 'h1', name: 'box', serviceState: 'running' },
      workspaces: [],
      onChanged: () => {}
    }
    const ui = serviceHarness(lang)
    Object.assign(ui.DICT[lang], DICT[lang])
    ui.DICT[lang]['common.unknownError'] = lang === 'zh' ? '未知错误' : 'Unknown error'
    await ui.startRestart(props)

    // What the real poller exposes while it retries: the running snapshot is
    // still there and `job.error` is the retry sentence. It is a status note,
    // not a failure of the operation.
    ui.setLive({ job: { state: 'running', title: 'restart', lines: ['working…'] }, error: retryText })
    let tree = ui.render(props)
    assert.ok(JSON.stringify(tree).includes(retryText), 'the retry hint must be visible while the job is running')
    assert.equal(findAll(tree, 'ErrorRow').length, 0, 'a transient retry must not take the final error path')
    assert.ok(hasStatus(tree), 'the running job status stays visible next to the hint')
    assert.equal(findAll(tree, 'pre').length, 0, 'no outcome is invented from a lookup failure')

    // A recovered lookup clears the hint; the job is still running.
    ui.setLive({ job: { state: 'running', title: 'restart', lines: ['working…'] }, error: '' })
    tree = ui.render(props)
    assert.equal(JSON.stringify(tree).includes(retryText), false, 'the hint must disappear once lookups recover')
    assert.equal(findAll(tree, 'ErrorRow').length, 0)
    assert.ok(hasStatus(tree))

    // When the poller gives up it calls onDone with unconfirmed; that must keep
    // using the existing final error path and replace the transient hint.
    ui.setLive({ job: { state: 'running', title: 'restart', lines: [] }, error: retryText })
    assert.ok(JSON.stringify(ui.render(props)).includes(retryText))
    tree = ui.finish({ state: 'unconfirmed', error: 'final warning' })
    const errorRow = findAll(tree, 'ErrorRow')[0]
    assert.ok(errorRow, 'unconfirmed still renders the final ErrorRow')
    assert.equal(errorRow.props.message, 'final warning')
    assert.equal(JSON.stringify(tree).includes(retryText), false, 'the retry hint must not linger after the final state')
    assert.equal(hasStatus(tree), false, 'jobId is cleared once the poller finishes')
  }
})

test('40: the retry button copy names failed and unconfirmed workspaces in both languages', () => {
  const DICT = { zh: {}, en: {} }
  runInNewContext(`${part('40-background-flow')}\n;({ DICT })`, { DICT, t: (key) => key })
  assert.equal(DICT.zh['job.outcome.retry'], '重试失败和未确认的工作区')
  assert.equal(DICT.en['job.outcome.retry'], 'Retry failed and unconfirmed workspaces')
  assert.equal(typeof DICT.zh['job.outcome.retrying'], 'string')
  assert.equal(typeof DICT.en['job.outcome.retrying'], 'string')
  // The old copy promised the button only retried failures.
  assert.doesNotMatch(DICT.zh['job.outcome.retry'], /^只重试失败/u)
  assert.doesNotMatch(DICT.en['job.outcome.retry'], /failed workspaces only/iu)
})

for (const [pkg, zh, en] of [['files', '文件', 'Files'], ['terminal', '终端', 'Terminal']]) {
  test(`${pkg}: saved language is re-read after module load and clearing it falls back to the live host`, () => {
    let saved = null
    const document = { documentElement: { lang: 'en-US' } }
    const window = { localStorage: { getItem: (key) => key === 'dsh-ssh-remote.lang' ? saved : null } }
    const source = ['10-locale.js', '20-api.js'].map((name) => pkgPart(pkg, name)).join('\n')
    const ui = runInNewContext(
      `${source}\n;({ title: () => t('${pkg}.title'), hint: ${pkg}HintText, readLang })`,
      { window, document, navigator: { language: 'en-US' } }
    )
    assert.equal(ui.readLang(), 'en')
    assert.equal(ui.title(), en)

    // The user explicitly saves the language that is already the host language
    // (no page reload), then the host switches language: the saved preference wins.
    saved = 'en'
    assert.equal(ui.readLang(), 'en')
    document.documentElement.lang = 'zh-CN'
    assert.equal(ui.readLang(), 'en', 'the saved preference must not be replaced by the cached module-load value')
    assert.equal(ui.title(), en)
    assert.equal(ui.hint({ hint: '请重试', hintEn: 'Retry' }), 'Retry')

    // Changing the saved preference takes effect on the next lookup.
    saved = 'zh'
    assert.equal(ui.readLang(), 'zh')
    assert.equal(ui.title(), zh)
    assert.equal(ui.hint({ hint: '请重试', hintEn: 'Retry' }), '请重试')

    // Clearing the preference falls back to the live host language, not to the
    // value that was saved at module load.
    saved = null
    assert.equal(ui.readLang(), 'zh')
    assert.equal(ui.title(), zh)
    document.documentElement.lang = 'en-GB'
    assert.equal(ui.readLang(), 'en')
    assert.equal(ui.title(), en)
    assert.equal(ui.hint({ hint: '请重试', hintEn: 'Retry' }), 'Retry')
  })
}
