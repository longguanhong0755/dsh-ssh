// 0.6.0-W5a-1: `lib/client/39-path-input.js` —— 两个目录选择器共用的路径输入判定。
// 失败含义:任一断言失败都表示「同一个路径输入在两个选择器里可能分流成导航/搜索
// 两种行为」（BACKLOG B-28 回归）。测试真实执行 part 源码里的函数，不做字符串匹配。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const partPath = join(here, '..', 'lib', 'client', '39-path-input.js')
const source = readFileSync(partPath, 'utf8')

// part 源码第一行是分片头，构建时会被剥掉；这里同样剥掉，剩下的就是共享作用域里那段正文。
const headerLine = source.split('\n')[0]
const body = source.slice(source.indexOf('\n') + 1)
const { classifyPathInput, resolvePathInput } = new Function(
  `${body}\nreturn { classifyPathInput, resolvePathInput }`
)()

test('分片头合法，正文不含 export / require / DOM 全局', () => {
  assert.equal(
    headerLine,
    '// part: 39-path-input -- path input classification shared by both directory pickers'
  )
  assert.ok(!body.includes('export'), '正文不得出现 export')
  assert.ok(!body.includes('require'), '正文不得出现 require')
  assert.ok(!/\bmodule\b/u.test(body), '正文不得触碰 module')
  assert.ok(!/\bdocument\b/u.test(body), '正文不得触碰 document')
  assert.ok(!/\bwindow\b/u.test(body), '正文不得触碰 window')
  assert.ok(!/\bprocess\b/u.test(body), '正文不得读 process')
})

test('正文全部位于分片缩进内（只有顶层 function 声明，没有顶层语句）', () => {
  const offenders = body
    .split('\n')
    .filter((line) => line.length > 0 && !line.startsWith(' '))
  assert.deepEqual(offenders, [])
})

test('绝对路径四分支：POSIX / 盘符两种写法 / UNC', () => {
  assert.deepEqual(classifyPathInput('/var/log'), { kind: 'absolute', value: '/var/log' })
  assert.deepEqual(classifyPathInput('C:\\Users'), { kind: 'absolute', value: 'C:\\Users' })
  assert.deepEqual(classifyPathInput('C:/Users'), { kind: 'absolute', value: 'C:/Users' })
  assert.deepEqual(classifyPathInput('\\\\server\\share\\dir'), {
    kind: 'absolute',
    value: '\\\\server\\share\\dir'
  })
  assert.equal(classifyPathInput('/var/log', { platform: 'posix' }).kind, 'absolute')
  assert.equal(classifyPathInput('C:\\Users', { platform: 'win32' }).kind, 'absolute')
})

test('`C:` 单独一个盘符不算绝对路径', () => {
  assert.notEqual(classifyPathInput('C:').kind, 'absolute')
  assert.deepEqual(classifyPathInput('C:'), { kind: 'search', value: 'C:' })
  assert.notEqual(classifyPathInput('C:Users').kind, 'absolute')
})

test('home 分支：~ / ~/x / ~\\x；~user 不是 home', () => {
  for (const raw of ['~', '~/logs', '~\\logs', '~', '  ~/logs  ']) {
    assert.equal(classifyPathInput(raw).kind, 'home', raw)
  }
  assert.deepEqual(classifyPathInput('~foo'), { kind: 'search', value: '~foo' })
  assert.notEqual(classifyPathInput('~foo/bar').kind, 'home')
})

test('相对分支：前置 ./ ../ .\\ ..\\ 或含分隔符', () => {
  for (const raw of ['./a', '../a', '.\\a', '..\\a', 'logs/x', 'logs\\x', '.', '..', './', '../']) {
    assert.equal(classifyPathInput(raw).kind, 'relative', raw)
  }
  assert.deepEqual(classifyPathInput('logs/x'), { kind: 'relative', value: 'logs/x' })
})

test('搜索分支：纯词、中文、带空格、空白', () => {
  for (const raw of ['readme', '日志', 'my file', 'a.txt']) {
    assert.equal(classifyPathInput(raw).kind, 'search', raw)
  }
  assert.deepEqual(classifyPathInput('my file'), { kind: 'search', value: 'my file' })
  assert.deepEqual(classifyPathInput(''), { kind: 'search', value: '' })
  assert.deepEqual(classifyPathInput('   '), { kind: 'search', value: '' })
  assert.deepEqual(classifyPathInput(undefined), { kind: 'search', value: '' })
  assert.deepEqual(classifyPathInput(null), { kind: 'search', value: '' })
})

test('value 是去首尾空白后的输入', () => {
  assert.deepEqual(classifyPathInput('  /var/log  '), { kind: 'absolute', value: '/var/log' })
  assert.deepEqual(classifyPathInput('  readme  '), { kind: 'search', value: 'readme' })
})

test('resolvePathInput：~ 按 homeDir 展开（posix 与 win32，两种分隔符）', () => {
  assert.equal(resolvePathInput('~', { platform: 'posix', homeDir: '/home/u' }), '/home/u')
  assert.equal(resolvePathInput('~', { platform: 'posix', homeDir: '/home/u/' }), '/home/u')
  assert.equal(
    resolvePathInput('~/logs', { platform: 'posix', homeDir: '/home/u' }),
    '/home/u/logs'
  )
  assert.equal(
    resolvePathInput('~/logs/', { platform: 'posix', homeDir: '/home/u' }),
    '/home/u/logs'
  )
  assert.equal(
    resolvePathInput('~\\logs', { platform: 'win32', homeDir: 'C:\\Users\\u' }),
    'C:\\Users\\u\\logs'
  )
  assert.equal(
    resolvePathInput('~/logs', { homeDir: '/home/u' }),
    '/home/u/logs',
    'platform 缺省时按 homeDir 风格推断'
  )
  assert.equal(resolvePathInput('~/logs', { platform: 'posix' }), '', '没有 homeDir 就不猜')
})

test('resolvePathInput：相对路径按 cwd 消解 . 和 ..', () => {
  assert.equal(
    resolvePathInput('../..', { platform: 'posix', cwd: '/home/u/projects/demo' }),
    '/home/u'
  )
  assert.equal(resolvePathInput('..', { platform: 'posix', cwd: '/home/u' }), '/home')
  assert.equal(resolvePathInput('./a', { platform: 'posix', cwd: '/home/u' }), '/home/u/a')
  assert.equal(resolvePathInput('../a', { platform: 'posix', cwd: '/home/u' }), '/home/a')
  assert.equal(resolvePathInput('logs/x', { platform: 'posix', cwd: '/home/u' }), '/home/u/logs/x')
  assert.equal(
    resolvePathInput('./a/./b/../c/', { platform: 'posix', cwd: '/home/u' }),
    '/home/u/a/c'
  )
  assert.equal(resolvePathInput('./a', { platform: 'win32', cwd: 'C:\\work' }), 'C:\\work\\a')
  assert.equal(resolvePathInput('..\\a', { platform: 'win32', cwd: 'C:\\work' }), 'C:\\a')
  assert.equal(
    resolvePathInput('logs\\x', { platform: 'win32', cwd: 'C:\\work' }),
    'C:\\work\\logs\\x'
  )
  assert.equal(
    resolvePathInput('logs/x', { cwd: 'C:\\work' }),
    'C:\\work\\logs\\x',
    'platform 缺省时按 cwd 风格推断'
  )
  assert.equal(resolvePathInput('./a', { platform: 'posix' }), '', '没有 cwd 就不猜')
})

test('resolvePathInput：.. 越根被夹到根（/ 与 C:\\ 与 UNC 共享根）', () => {
  assert.equal(resolvePathInput('../../../../..', { platform: 'posix', cwd: '/home/u' }), '/')
  assert.equal(resolvePathInput('..', { platform: 'posix', cwd: '/' }), '/')
  assert.equal(resolvePathInput('..\\..\\..', { platform: 'win32', cwd: 'C:\\Users\\u' }), 'C:\\')
  assert.equal(resolvePathInput('..', { platform: 'win32', cwd: 'C:\\' }), 'C:\\')
  assert.equal(
    resolvePathInput('\\\\server\\share\\..\\..\\x', { platform: 'win32' }),
    '\\\\server\\share\\x',
    'UNC 的根是 server + share，不能退到裸 server'
  )
})

test('resolvePathInput：盘符与 UNC 大小写按用户输入保留（内部比较不敏感）', () => {
  assert.equal(resolvePathInput('c:\\Users', { platform: 'win32' }), 'c:\\Users')
  assert.equal(resolvePathInput('C:/Users', { platform: 'win32' }), 'C:/Users')
  assert.equal(
    resolvePathInput('\\\\Server\\Share\\dir', { platform: 'win32' }),
    '\\\\Server\\Share\\dir'
  )
  assert.equal(
    resolvePathInput('c:\\Users\\..\\..', { platform: 'win32' }),
    'c:\\',
    '小写盘符同样被认成根'
  )
})

test('resolvePathInput：绝对输入就地消解，并保留用户的分隔符风格', () => {
  assert.equal(resolvePathInput('/var/log/', {}), '/var/log')
  assert.equal(resolvePathInput('/', {}), '/')
  assert.equal(resolvePathInput('/var/./log/../log2', {}), '/var/log2')
  assert.equal(resolvePathInput('C:/Users/./x/../y', { platform: 'win32' }), 'C:/Users/y')
  assert.equal(resolvePathInput('C:\\Users\\x\\..\\y', { platform: 'win32' }), 'C:\\Users\\y')
  assert.equal(
    resolvePathInput('\\\\server\\share\\dir\\..', { platform: 'win32' }),
    '\\\\server\\share'
  )
  assert.equal(resolvePathInput('C:\\Users\\x'), 'C:\\Users\\x', '无 ctx 时按输入风格推断')
})

test('resolvePathInput：搜索输入返回空串', () => {
  assert.equal(resolvePathInput('readme', { platform: 'posix', cwd: '/home/u' }), '')
  assert.equal(resolvePathInput('日志', { platform: 'posix', cwd: '/home/u' }), '')
  assert.equal(resolvePathInput('my file', { platform: 'win32', cwd: 'C:\\work' }), '')
  assert.equal(resolvePathInput('', {}), '')
  assert.equal(resolvePathInput('   ', { platform: 'posix', cwd: '/home/u' }), '')
})

test('两个函数是纯函数：不改 ctx、结果稳定', () => {
  const ctx = Object.freeze({ platform: 'win32', cwd: 'C:\\work', homeDir: 'C:\\Users\\u' })
  const first = resolvePathInput('~\\logs', ctx)
  const second = resolvePathInput('~\\logs', ctx)
  assert.equal(first, 'C:\\Users\\u\\logs')
  assert.equal(second, first)
  assert.deepEqual(ctx, { platform: 'win32', cwd: 'C:\\work', homeDir: 'C:\\Users\\u' })
  assert.equal(classifyPathInput('~/logs').kind, 'home')
})

test('已定边界：重复分隔符、homeDir 尾斜杠、posix 里手打的反斜杠', () => {
  assert.equal(resolvePathInput('/', {}), '/')
  assert.equal(resolvePathInput('//', {}), '/', '重复根斜杠归一成一个根')
  assert.equal(resolvePathInput('/a//b', {}), '/a/b', '中间重复斜杠归一')
  assert.equal(resolvePathInput('~', { platform: 'posix', homeDir: '/home/u/' }), '/home/u')
  assert.equal(
    resolvePathInput('~\\', { platform: 'win32', homeDir: 'C:\\Users\\u\\' }),
    'C:\\Users\\u'
  )
  assert.equal(
    resolvePathInput('logs\\x', { platform: 'posix', cwd: '/home/u' }),
    '/home/u/logs/x',
    'posix 列表里手打反斜杠仍当分隔符：用户想进目录，不是在找一个带反斜杠的文件名'
  )
  assert.equal(
    resolvePathInput('log\\x', {}),
    '',
    '没有 ctx 就落不了地：返回空串，由调用方先看 classifyPathInput 的 kind，别把空串当搜索'
  )
  assert.equal(resolvePathInput('~/a/../b', { platform: 'posix', homeDir: '/home/u' }), '/home/u/b')
  assert.equal(resolvePathInput('~/日志', { platform: 'posix', homeDir: '/home/u' }), '/home/u/日志')
  assert.equal(resolvePathInput('a b/c', { platform: 'posix', cwd: '/home/u' }), '/home/u/a b/c')
})

test('绝对输入按自己写法的风格解析，不受 ctx.platform 覆盖', () => {
  assert.equal(resolvePathInput('C:\\Users', { platform: 'posix' }), 'C:\\Users')
  assert.equal(resolvePathInput('/var/log', { platform: 'win32' }), '/var/log')
  assert.equal(classifyPathInput('C:\\Users', { platform: 'posix' }).kind, 'absolute')
})
