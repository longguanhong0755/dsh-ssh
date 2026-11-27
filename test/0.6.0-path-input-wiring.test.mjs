// 0.6.0-W5a-2: 两个目录选择器接入共享路径判定（B-28 收尾）。
//
// 失败含义:
//  1. 源码级断言失败 → 某个选择器又长回了自己的一套绝对/相对路径判定，
//     两个输入框对同一串字符的响应会再次分叉（B-28 回归）。
//  2. 行为级断言失败 → 分流本身错了：路径被当成搜索（点了没反应），
//     或搜索被当成路径（一输入就跳走）。
//
// 判定规则在 `39-path-input.js`（其自身行为已由 0.6.0-path-input.test.mjs 锁定）；
// 本文件只锁「两个选择器是否真的接上了它」。这里真实执行 part 源码里的
// `browserPathContext` / `browserPathIntent`，不做字符串匹配式的“假装通过”。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const clientDir = join(here, '..', 'lib', 'client')
const REMOTE_PART = '62-remote-browser.js'
const LOCAL_PART = '80-local-folder-browser.js'

const remoteSource = readFileSync(join(clientDir, REMOTE_PART), 'utf8')
const localSource = readFileSync(join(clientDir, LOCAL_PART), 'utf8')
const ruleSource = readFileSync(join(clientDir, '39-path-input.js'), 'utf8')

/** 剥掉 `// part:` 分片头，剩下的正文在构建后就是共享作用域里的一段。 */
function partBody(source) {
  return source.slice(source.indexOf('\n') + 1)
}

/**
 * 从一段 part 正文里切出 `function <name>(...) { ... }` 的完整源码（花括号配平）。
 * 找不到就抛错——少一个函数说明接线被改动了，这本身就该失败。
 */
function extractFunction(body, name, file) {
  const start = body.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `${file} 里找不到 function ${name}`)
  let depth = 0
  let seen = false
  for (let index = start; index < body.length; index += 1) {
    const ch = body[index]
    if (ch === '{') { depth += 1; seen = true; continue }
    if (ch !== '}') continue
    depth -= 1
    if (seen && depth === 0) return body.slice(start, index + 1)
  }
  throw new Error(`${file} 里 function ${name} 的花括号没有配平`)
}

const ruleBody = partBody(ruleSource)
const { classifyPathInput, resolvePathInput } = new Function(
  `${ruleBody}\nreturn { classifyPathInput, resolvePathInput }`
)()

// 接线层：62 提供 `browserPathContext` + `browserPathIntent`，两个选择器共用。
// `t()` 换成“返回 key”，断言文案分支时只认 key，不锁具体措辞。
const wiring = new Function(
  'classifyPathInput',
  'resolvePathInput',
  't',
  `${extractFunction(partBody(remoteSource), 'browserPathContext', REMOTE_PART)}
${extractFunction(partBody(remoteSource), 'browserPathIntent', REMOTE_PART)}
return { browserPathContext, browserPathIntent }`
)(classifyPathInput, resolvePathInput, (key) => key)
const { browserPathIntent } = wiring

// 一个“远端已列出 ~/work”的列表响应，形状与 /ssh-remote/remote/list 一致。
const POSIX_LISTING = { path: '/home/u/work', home: '/home/u', parent: '/home/u', entries: [] }
// 本机 Windows 列表响应，形状与 /ssh-remote/local/list 一致。
const WINDOWS_LISTING = { path: 'C:\\Users\\u', home: 'C:\\Users\\u', parent: 'C:\\Users', entries: [] }

test('两个选择器都走共享判定：62 提供分流函数，80 调用同一个函数', () => {
  assert.match(remoteSource, /\bclassifyPathInput\s*\(/u, `${REMOTE_PART} 必须调用 classifyPathInput`)
  assert.match(remoteSource, /\bresolvePathInput\s*\(/u, `${REMOTE_PART} 必须调用 resolvePathInput`)
  assert.match(localSource, /\bbrowserPathIntent\s*\(/u, `${LOCAL_PART} 必须调用共享的 browserPathIntent`)
})

test('共享判定的调用点唯一：两个文件里各只有一处 classifyPathInput/resolvePathInput', () => {
  const count = (source, pattern) => (source.match(pattern) ?? []).length
  assert.equal(count(remoteSource, /\bclassifyPathInput\s*\(/gu), 1, '分流只能有一处实现')
  assert.equal(count(remoteSource, /\bresolvePathInput\s*\(/gu), 1, '解析只能有一处实现')
  // 80 不再自己判定，也不再自己解析：判定/解析都只有 62 那一份。
  assert.equal(count(localSource, /\bclassifyPathInput\s*\(/gu), 0, '80 不要复制一份判定')
  assert.equal(count(localSource, /\bresolvePathInput\s*\(/gu), 0, '80 不要复制一份解析')
})

test('两个选择器都按 kind === 搜索 分流，没有第二套路径嗅探', () => {
  for (const [file, source] of [[REMOTE_PART, remoteSource], [LOCAL_PART, localSource]]) {
    assert.match(source, /kind === 'search'/u, `${file} 必须显式判断搜索分支`)
    // 旧的“看起来像绝对路径就跳转”的嗅探不许回来：盘符、UNC、`~` 前缀的正则
    // 只允许存在于 39-path-input.js。
    assert.ok(!/\^\[A-Za-z\]:/u.test(partBody(source)), `${file} 不得自建盘符判定`)
    assert.ok(!/\^\\\\\\\\/u.test(partBody(source)), `${file} 不得自建 UNC 判定`)
    assert.ok(!/startsWith\('~'\)/u.test(partBody(source)), `${file} 不得自建 ~ 判定`)
    assert.ok(!/startsWith\('\/'\)/u.test(partBody(source)), `${file} 不得自建根路径判定`)
  }
})

test('纯词是搜索：返回过滤词，不返回导航目标', () => {
  for (const raw of ['logs', 'readme', '日志', 'my file', '']) {
    const intent = browserPathIntent(raw, POSIX_LISTING)
    assert.equal(intent.kind, 'search', raw)
    assert.equal(intent.target, '', `${raw} 不该被当成路径`)
    assert.equal(intent.message, '')
  }
  assert.equal(browserPathIntent('  logs  ', POSIX_LISTING).query, 'logs', '过滤词去首尾空白')
  assert.equal(browserPathIntent('', POSIX_LISTING).query, '')
})

test('绝对路径原样导航（远端 POSIX / 本机 Windows 盘符）', () => {
  const posix = browserPathIntent('/var/log', POSIX_LISTING)
  assert.equal(posix.kind, 'absolute')
  assert.equal(posix.target, '/var/log')
  assert.equal(posix.query, '', '绝对路径不得留下过滤词')

  const drive = browserPathIntent('C:\\Users\\u\\Projects', WINDOWS_LISTING, 'win32')
  assert.equal(drive.kind, 'absolute')
  assert.equal(drive.target, 'C:\\Users\\u\\Projects')
})

test('~ 输入按列表响应的 home 解析成真实目录，导航到 home', () => {
  const home = browserPathIntent('~', POSIX_LISTING)
  assert.equal(home.kind, 'home')
  assert.equal(home.target, '/home/u', '~ 应落到列表报告的 home')

  const child = browserPathIntent('~/logs', POSIX_LISTING)
  assert.equal(child.kind, 'home')
  assert.equal(child.target, '/home/u/logs')
  assert.equal(child.query, '')

  const windows = browserPathIntent('~\\logs', WINDOWS_LISTING, 'win32')
  assert.equal(windows.kind, 'home')
  assert.equal(windows.target, 'C:\\Users\\u\\logs', '反斜杠写法在 Windows 上同样拼接')
})

test('还没列出目录时，~ 原样交给后端（listFiles 自己展开 ~），不降级成搜索', () => {
  const intent = browserPathIntent('~/logs', null)
  assert.equal(intent.kind, 'home', 'kind 由输入自身判定，不依赖列表')
  assert.equal(intent.target, '~/logs', '两个列表接口都能自己展开 ~，原样传下去最稳')
  assert.equal(intent.query, '', '不能悄悄变成过滤词')
  assert.equal(intent.message, '')
})

test('相对路径按当前列出的目录解析；没有 cwd 时给可操作提示而不是搜', () => {
  const child = browserPathIntent('logs/x', POSIX_LISTING)
  assert.equal(child.kind, 'relative')
  assert.equal(child.target, '/home/u/work/logs/x')
  assert.equal(child.query, '')

  const up = browserPathIntent('../sibling', POSIX_LISTING)
  assert.equal(up.target, '/home/u/sibling', '.. 要消解掉')

  const bare = browserPathIntent('..', POSIX_LISTING)
  assert.equal(bare.target, '/home/u')

  const noCwd = browserPathIntent('logs/x', null)
  assert.equal(noCwd.kind, 'relative')
  assert.equal(noCwd.target, '')
  assert.equal(noCwd.query, '', '解析不了的相对路径不许当搜索')
  assert.equal(noCwd.message, 'z.browserPathNoCwd', '要给“先列出一个目录”的提示')
})

test('ctx 的字段来自列表响应本身：path 当 cwd、home 当 homeDir', () => {
  assert.deepEqual(wiring.browserPathContext(POSIX_LISTING), {
    cwd: '/home/u/work',
    homeDir: '/home/u'
  })
  assert.deepEqual(wiring.browserPathContext(null), { cwd: '', homeDir: '' })
  assert.deepEqual(
    wiring.browserPathContext(WINDOWS_LISTING, 'win32'),
    { cwd: 'C:\\Users\\u', homeDir: 'C:\\Users\\u', platform: 'win32' }
  )
  // 未知平台不写进 ctx：让规则按路径自身写法推断，别凭空断言远端是 POSIX。
  assert.equal('platform' in wiring.browserPathContext(POSIX_LISTING, ''), false)
  assert.equal('platform' in wiring.browserPathContext(POSIX_LISTING, 'darwin'), false)
})

test('两个选择器的提交口都只经过 submit，不再直接 load 草稿', () => {
  // 回车与「跳转」两个入口都必须走同一条判定；直接 load(draft) 会绕过四分支。
  for (const [file, source] of [[REMOTE_PART, remoteSource], [LOCAL_PART, localSource]]) {
    const body = partBody(source)
    const pickerStart = body.indexOf('function ' + (file === REMOTE_PART ? 'RemoteBrowser' : 'LocalBrowser'))
    assert.notEqual(pickerStart, -1)
    const picker = body.slice(pickerStart)
    assert.match(picker, /submit\(draft\)/u, `${file} 的两个提交口都要走 submit`)
    assert.ok(!/load\(\s*draft\.trim\(\)/u.test(picker), `${file} 不许再把草稿直接丢给 load`)
    assert.ok(!/load\(\s*draft\s*\)/u.test(picker), `${file} 不许再把草稿直接丢给 load`)
  }
})

/**
 * 切出某个选择器组件的正文（从 `function <Name>(` 到片段结尾）。
 * 两个选择器都是本 part 的最后一个组件，尾部只剩常量表，不含 goLabel。
 */
function pickerBody(source, name, file) {
  const body = partBody(source)
  const start = body.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `${file} 里找不到 function ${name}`)
  return body.slice(start)
}

// W5a-3 收尾：「跳转」按钮的文案必须来自 goLabel——也就是 submit() 用的同一个
// 判定器。写死 `t('z.browserGo')` 会让按钮承诺“跳转”，按下去却变成过滤；
// 注释说的“按钮会预告结果”就成了假话（B-28 回归）。
test('两个选择器的「跳转」按钮文案来自 goLabel，不是写死的 t(\'z.browserGo\')', () => {
  for (const [file, source, name] of [
    [REMOTE_PART, remoteSource, 'RemoteBrowser'],
    [LOCAL_PART, localSource, 'LocalBrowser']
  ]) {
    const picker = pickerBody(source, name, file)
    assert.match(picker, /\},\s*goLabel\)/u, `${file} 的「跳转」按钮文案必须用 goLabel`)
    assert.ok(
      !/\},\s*t\('z\.browserGo'\)\)/u.test(picker),
      `${file} 的「跳转」按钮不许再写死 t('z.browserGo')`
    )
  }
})

// goLabel 必须既被赋值又被消费：只赋值不消费就是 dead variable，
// 等于按钮又退回写死文案（W5a-2 留下的那个缺陷）。
test('goLabel 在每个选择器里都出现 ≥ 2 次：定义 + 使用', () => {
  for (const [file, source, name] of [
    [REMOTE_PART, remoteSource, 'RemoteBrowser'],
    [LOCAL_PART, localSource, 'LocalBrowser']
  ]) {
    const picker = pickerBody(source, name, file)
    assert.match(picker, /\bconst\s+goLabel\s*=/u, `${file} 必须定义 goLabel`)
    const occurrences = (picker.match(/\bgoLabel\b/gu) ?? []).length
    assert.ok(
      occurrences >= 2,
      `${file} 的 goLabel 必须至少出现 2 次（定义 + 使用），实际 ${occurrences} 次`
    )
  }
})
