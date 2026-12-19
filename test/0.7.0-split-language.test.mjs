import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const hints = { hint: '请重试', hintEn: 'Retry' }

for (const [pkg, zh, en] of [['files', '文件', 'Files'], ['terminal', '终端', 'Terminal']]) {
  const source = ['10-locale.js', '20-api.js'].map((name) =>
    readFileSync(new URL(`../packages/${pkg}/client/${name}`, import.meta.url), 'utf8')
  ).join('\n')
  function load({ saved, document = { documentElement: { lang: 'en-US' } }, browser = 'zh-CN' } = {}) {
    const window = { localStorage: { getItem: (key) => key === 'dsh-ssh-remote.lang' ? saved : null } }
    return vm.runInNewContext(`${source}\n;({title: () => t('${pkg}.title'), hint: ${pkg}HintText})`, {
      window, document, navigator: { language: browser }
    })
  }

  test(`${pkg}: language follows the host on the next title and hint lookup`, () => {
    const document = { documentElement: { lang: 'en-US' } }
    const ui = load({ document })
    assert.equal(ui.title(), en)
    assert.equal(ui.hint(hints), hints.hintEn)
    document.documentElement.lang = 'zh-Hant'
    assert.equal(ui.hint(hints), hints.hint)
    assert.equal(ui.title(), zh)
    document.documentElement.lang = 'ja'
    assert.equal(ui.title(), en)
    assert.equal(ui.hint(hints), hints.hintEn)
  })

  test(`${pkg}: plugin override controls the error hint as well as the title`, () => {
    const chinese = load({ saved: 'zh' })
    assert.equal(chinese.title(), zh)
    assert.equal(chinese.hint(hints), hints.hint)
    const english = load({ saved: 'en', document: { documentElement: { lang: 'zh' } } })
    assert.equal(english.title(), en)
    assert.equal(english.hint(hints), hints.hintEn)
    assert.equal(english.hint({ hint: hints.hint }), hints.hint)
    assert.equal(chinese.hint({ hintEn: hints.hintEn }), hints.hintEn)
    assert.equal(english.hint({}), '')
  })

  test(`${pkg}: unreadable or absent host language uses browser language`, () => {
    for (const document of [null, { documentElement: { lang: ' ' } }, { get documentElement() { throw new Error('unavailable') } }]) {
      const ui = load({ saved: 'unknown', document, browser: 'en-GB' })
      assert.equal(ui.title(), en)
      assert.equal(ui.hint(hints), hints.hintEn)
    }
  })
}
