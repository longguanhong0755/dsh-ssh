// 0.7.0：no-clobber 提交的原子性与「响应丢失后不重复发送」回归。
//
// 约束（旧两步 `ln && rm` 的漏洞）：`ln -T` 已把目标名原子地指向临时文件
// 的 inode，但随后 `rm` 失败（权限、目录被改、连接断）时旧脚本返回非零，
// 任务被判失败；重试时 `.part` 还在、目标也已存在，旧逻辑把「目标已存在」
// 当成冲突，用户永远无法完成这次上传，而目标其实已经落位。
//
// 新契约（POSIX）：
//   if ln -T -- <from> <to> 2>/dev/null || [ <from> -ef <to> ]; then
//     if rm -- <from> 2>/dev/null; then printf Y; else printf C; fi
//   else printf N; fi
// Y = 落位且临时名已清理；C = 落位但清理待办（仍算提交成功）；
// N = 没落位（目标是别的文件，或 ln 失败）。`-ef` 只在同一设备 + 同一 inode
// 时为真：预存的「同内容不同 inode」目标仍然是冲突，绝不覆盖。
//
// 测试分四层：
//   1. createSshRemote 的脚本字节形状与 Y/C/N/垃圾输出解析；
//   2. legacy / split 两个 TransferManager（真实本地 fs，注入的远端契约）：
//      上传重试凭同 inode 收口、同内容不同 inode 仍冲突、批量丢失回执后
//      同趟逐文件收口、完成后仍校验目标大小；
//   3. 本地下载（legacy / split）：link 成功后 unlink 失败只 warn 不算失败、
//      link 成功但响应丢失后重试凭同 inode 收口、晚到的同内容目标仍冲突；
//   4. host-core files-access 的 no-clobber moveIntoPlace 使用同一三态脚本。

import assert from 'node:assert/strict'
import { link as nodeLink, mkdtemp, readFile, rm, stat, unlink as nodeUnlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'

import { TransferManager, createSshRemote } from '../lib/transfer.js'
import { TransferManager as SplitManager } from '../packages/files/transfer.js'
import { createFilesAccess } from '../packages/host-core/files-access.js'

const HOST = { id: 'h-atomic' }
const DATA = Buffer.from('abcdefgh')

// ── 1. createSshRemote：脚本与三态回执 ────────────────────────────────────

function scriptedRemote(respond) {
  const state = { commands: [] }
  const targets = {
    async exec(host, command) {
      const script = String(command)
      if (script === 'uname -s') return { code: 0, stdout: 'Linux\n', stderr: '' }
      if (script === 'cmd /c ver') return { code: 1, stdout: '', stderr: '' }
      state.commands.push(script)
      return respond(script)
    }
  }
  return { remote: createSshRemote({ targets }), state }
}

const SINGLE_EXCLUSIVE = "if ln -T -- '/r/a.part' '/r/a' 2>/dev/null || [ '/r/a.part' -ef '/r/a' ]; then if rm -- '/r/a.part' 2>/dev/null; then printf Y; else printf C; fi; else printf N; fi"

test('POSIX no-clobber single commit: Y and C are landed, N is a final conflict, garbage is inconclusive', async () => {
  for (const stdout of ['Y\n', 'C']) {
    const { remote, state } = scriptedRemote(() => ({ code: 0, stdout, stderr: '' }))
    await remote.moveIntoPlace(HOST, '/r/a.part', '/r/a', { noClobber: true })
    assert.equal(state.commands.length, 1)
    assert.equal(state.commands[0], SINGLE_EXCLUSIVE, 'the script must be the three-state POSIX shape byte for byte')
  }

  const n = scriptedRemote(() => ({ code: 0, stdout: 'N\n', stderr: '' }))
  await assert.rejects(
    n.remote.moveIntoPlace(HOST, '/r/a.part', '/r/a', { noClobber: true }),
    (error) => {
      assert.equal(error.code, 'transfer-target-changed')
      assert.equal(error.definitive, true, 'N proves the target name was not created by us')
      return true
    }
  )

  const garbage = scriptedRemote(() => ({ code: 0, stdout: '?', stderr: '' }))
  await assert.rejects(
    garbage.remote.moveIntoPlace(HOST, '/r/a.part', '/r/a', { noClobber: true }),
    (error) => {
      assert.equal(error.code, undefined, 'an unreadable answer must stay inconclusive for the landed-probe')
      assert.notEqual(error.definitive, true)
      return true
    }
  )

  const failed = scriptedRemote(() => ({ code: 1, stdout: '', stderr: 'boom' }))
  await assert.rejects(
    failed.remote.moveIntoPlace(HOST, '/r/a.part', '/r/a', { noClobber: true }),
    (error) => {
      assert.equal(error.code, 'transfer-target-changed')
      assert.equal(error.definitive, true)
      return true
    }
  )
})

test('POSIX no-clobber batch commit: Y and C succeed, N fails, every untrusted answer falls back', async () => {
  const pairs = [
    { from: '/r/a.part', to: '/r/a', noClobber: true },
    { from: '/r/b.part', to: '/r/b', noClobber: true },
    { from: '/r/c.part', to: '/r/c', noClobber: true }
  ]
  const { remote, state } = scriptedRemote(() => ({ code: 0, stdout: 'YCN', stderr: '' }))
  const answers = await remote.moveIntoPlaceMany(HOST, pairs)
  assert.ok(answers instanceof Map)
  assert.equal(answers.get('/r/a.part'), true, 'Y = landed')
  assert.equal(answers.get('/r/b.part'), true, 'C = landed, cleanup pending')
  assert.equal(answers.get('/r/c.part'), false, 'N = not landed')
  assert.equal(state.commands.length, 1)
  assert.equal(
    state.commands[0],
    [
      "if ln -T -- '/r/a.part' '/r/a' 2>/dev/null || [ '/r/a.part' -ef '/r/a' ]; then if rm -- '/r/a.part' 2>/dev/null; then printf Y; else printf C; fi; else printf N; fi",
      "if ln -T -- '/r/b.part' '/r/b' 2>/dev/null || [ '/r/b.part' -ef '/r/b' ]; then if rm -- '/r/b.part' 2>/dev/null; then printf Y; else printf C; fi; else printf N; fi",
      "if ln -T -- '/r/c.part' '/r/c' 2>/dev/null || [ '/r/c.part' -ef '/r/c' ]; then if rm -- '/r/c.part' 2>/dev/null; then printf Y; else printf C; fi; else printf N; fi"
    ].join('; ')
  )

  const hostile = [
    { label: 'wrong length', result: { code: 0, stdout: 'YY', stderr: '' } },
    { label: 'unexpected letter', result: { code: 0, stdout: 'Y?N', stderr: '' } },
    { label: 'empty output', result: { code: 0, stdout: '', stderr: '' } },
    { label: 'trailing garbage', result: { code: 0, stdout: 'YCNX', stderr: '' } },
    { label: 'non-zero exit', result: { code: 1, stdout: 'YCN', stderr: 'boom' } }
  ]
  for (const { label, result } of hostile) {
    const world = scriptedRemote(() => result)
    assert.equal(await world.remote.moveIntoPlaceMany(HOST, pairs), null, `untrusted batch output must fall back: ${label}`)
  }
})

// ── 2/3. Manager 层：真实本地 fs，注入的远端契约 ──────────────────────────

async function fixture(t, Manager, hooks = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'transfer-atomic-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const local = join(dir, 'a')
  const files = new Map()
  let nextIno = 1
  const put = (path, bytes, ino = nextIno++) => {
    files.set(path, { data: Buffer.from(bytes), ino })
    return files.get(path)
  }
  const get = (path) => {
    const entry = files.get(path)
    if (!entry) throw Object.assign(new Error('no such file'), { code: 2 })
    return entry
  }
  const rmFails = () => (typeof hooks.rmFails === 'function' ? hooks.rmFails() === true : hooks.rmFails === true)
  const stats = { writes: [], moves: [], batches: [], logs: [], reads: [] }

  // A tiny model of the new POSIX commit: link-or-fail, `-ef` same inode,
  // rm is post-commit cleanup. Returns the Y/C/N token the script would print.
  const commit = (from, to, noClobber) => {
    const source = get(from)
    if (!noClobber) {
      files.set(to, { data: source.data, ino: nextIno++ })
      files.delete(from)
      return 'Y'
    }
    if (files.has(to)) {
      if (get(to).ino !== source.ino) return 'N'
    } else {
      files.set(to, { data: source.data, ino: source.ino })
    }
    if (rmFails()) return 'C'
    files.delete(from)
    return 'Y'
  }

  const remote = {
    async stat(_, path) {
      const size = get(path).data.length
      return { size: typeof hooks.statSize === 'function' ? hooks.statSize(path, size) ?? size : size }
    },
    async exists(_, path) { return files.has(path) },
    async unlink(_, path) { files.delete(path) },
    async openRead(_, path, { start = 0 } = {}) {
      stats.reads.push(path)
      const bytes = get(path).data.subarray(start)
      const stream = Readable.from([bytes])
      return { stream, close: () => stream.destroy() }
    },
    async openWrite(_, path, { flags }) {
      stats.writes.push(flags)
      if (flags === 'w') put(path, Buffer.alloc(0))
      const stream = new Writable({
        write(chunk, _, cb) {
          const entry = get(path)
          entry.data = Buffer.concat([entry.data, chunk])
          cb()
        },
        final(cb) { cb() }
      })
      return { stream, close: () => stream.destroy() }
    },
    async moveIntoPlace(_, from, to, { noClobber } = {}) {
      stats.moves.push({ from, to, noClobber })
      hooks.beforeMove?.(files, from, to)
      if (!files.has(from)) throw Object.assign(new Error('no such file'), { code: 2 })
      const token = commit(from, to, noClobber)
      if (token === 'N') throw Object.assign(new Error('exists'), { code: 'transfer-target-changed', definitive: true })
      hooks.afterLink?.(files, from, to)
    }
  }
  if (!hooks.noBatch) {
    remote.moveIntoPlaceMany = async (_, pairs) => {
      stats.batches.push(pairs.map((pair) => ({ ...pair })))
      hooks.beforeBatch?.(files, pairs)
      const answers = new Map()
      for (const { from, to, noClobber } of pairs) {
        if (!files.has(from)) {
          answers.set(from, false)
          continue
        }
        const token = commit(from, to, noClobber)
        answers.set(from, token === 'Y' || token === 'C')
      }
      hooks.afterBatch?.(files, answers)
      return answers
    }
  }
  const core = { files: {
    stat: ({ path }) => remote.stat(HOST, path),
    openReadStream: ({ path, start }) => remote.openRead(HOST, path, { start }),
    openWriteStream: ({ path, flags }) => remote.openWrite(HOST, path, { flags }),
    moveIntoPlace: ({ from, to, noClobber }) => remote.moveIntoPlace(HOST, from, to, { noClobber }),
    unlink: ({ path }) => remote.unlink(HOST, path)
  } }
  core.files.moveIntoPlace.noClobber = true

  const manager = new Manager({
    remote,
    core,
    fs: hooks.fs,
    log: (level, message) => stats.logs.push({ level, message })
  })
  t.after(() => manager.dispose())
  const upload = async (conflict = 'rename', localPaths = [local]) =>
    manager.whenSettled((await manager.enqueueUpload({ host: HOST, hostId: HOST.id, remoteDir: '/r', localPaths, conflict })).id)
  const download = async (conflict = 'rename') =>
    manager.whenSettled((await manager.enqueueDownload({ host: HOST, hostId: HOST.id, remotePaths: ['/r/a'], localDir: dir, conflict })).id)
  return { manager, files, stats, dir, local, put, get, remote, upload, download }
}

for (const [label, Manager] of [['legacy', TransferManager], ['split', SplitManager]]) {
  test(`${label} upload retry adopts its own landed hard link (response lost after link, rm still pending)`, async (t) => {
    let lost = true
    let cleanupFails = true
    const f = await fixture(t, Manager, {
      rmFails: () => cleanupFails,
      afterLink: () => {
        if (!lost) return
        lost = false
        throw Object.assign(new Error('response lost'), { code: 'ECONNRESET' })
      }
    })
    await writeFile(f.local, DATA)
    const first = await f.upload()
    assert.equal(first.state, 'failed', 'the lost answer fails this attempt')
    const partPath = f.manager.tasks.get(first.id).items[0].partPath
    assert.ok(f.files.has(partPath), 'link landed but rm failed: the part is still there')
    assert.equal(f.get('/r/a').ino, f.get(partPath).ino, 'target is the same inode as the part')
    assert.equal(f.stats.writes.length, 1)

    cleanupFails = false
    const retried = await f.manager.retry(first.id)
    const second = await f.manager.whenSettled(retried.id)
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.equal(f.stats.writes.length, 1, 'retry must not re-send a byte')
    assert.equal(f.stats.moves.length, 2, 'one lost commit + one idempotent same-inode commit')
    assert.equal(f.files.has(partPath), false, 'the idempotent commit removes the temp name')
    assert.deepEqual(f.get('/r/a').data, DATA)
    assert.equal(second.files.done, 1)
  })

  test(`${label} retry never adopts a same-content target with a different inode`, async (t) => {
    const f = await fixture(t, Manager, {
      beforeMove(files, from, to) {
        if (to === '/r/a' && !files.has(to)) files.set(to, { data: Buffer.from(DATA), ino: 999999 })
      }
    })
    await writeFile(f.local, DATA)
    const first = await f.upload()
    assert.equal(first.state, 'failed')
    assert.equal(first.error.code, 'transfer-target-changed')
    assert.equal(f.get('/r/a').ino, 999999, 'the pre-existing target was not replaced')

    const retried = await f.manager.retry(first.id)
    const second = await f.manager.whenSettled(retried.id)
    assert.equal(second.state, 'failed')
    assert.equal(second.error.code, 'transfer-target-changed', 'same bytes, different inode is still a conflict')
    assert.equal(f.stats.writes.length, 1, 'the conflict is decided before re-sending anything')
    assert.equal(f.get('/r/a').ino, 999999)
    assert.equal(f.get('/r/a').data.toString(), DATA.toString())
    const partPath = f.manager.tasks.get(first.id).items[0].partPath
    assert.ok(f.files.has(partPath), 'the part is left for a user decision, not silently discarded')
  })

  test(`${label} upload: a definitive conflict stays sticky after its part is removed`, async (t) => {
    const f = await fixture(t, Manager, {
      beforeMove(files, from, to) {
        if (to === '/r/a' && !files.has(to)) files.set(to, { data: Buffer.from(DATA), ino: 999999 })
      }
    })
    await writeFile(f.local, DATA)
    const first = await f.upload()
    assert.equal(first.state, 'failed')
    assert.equal(first.error.code, 'transfer-target-changed')
    const item = f.manager.tasks.get(first.id).items[0]
    assert.equal(item.targetConflict, true, 'the definitive conflict is recorded on the item')
    const partPath = item.partPath
    assert.ok(f.files.has(partPath), 'the conflicting part is left in place')
    assert.equal(f.stats.writes.length, 1)
    assert.equal(f.stats.moves.length, 1)

    f.files.delete(partPath) // the stale part is cleaned up before the retry
    const retried = await f.manager.retry(first.id)
    const second = await f.manager.whenSettled(retried.id)
    assert.equal(second.state, 'failed')
    assert.equal(second.error.code, 'transfer-target-changed')
    assert.equal(f.stats.writes.length, 1, 'no byte is sent even though only the target digest is left')
    assert.equal(f.stats.moves.length, 1, 'the sticky conflict is decided before any move')
    assert.equal(f.get('/r/a').ino, 999999, 'the other file still owns the target')
    assert.deepEqual(f.get('/r/a').data, DATA)
    assert.equal(f.files.has(partPath), false, 'the retry did not recreate the part')
  })

  test(`${label} upload: a conflict discovered by the retry's adopt step is sticky too`, async (t) => {
    let lose = true
    const f = await fixture(t, Manager, {
      beforeMove() {
        if (!lose) return
        lose = false
        throw Object.assign(new Error('response lost before commit'), { code: 'ECONNRESET' })
      }
    })
    await writeFile(f.local, DATA)
    const first = await f.upload()
    assert.equal(first.state, 'failed')
    assert.equal(first.error.code, 'transfer-connection-lost')
    const firstItem = f.manager.tasks.get(first.id).items[0]
    assert.equal(firstItem.targetConflict, undefined, 'a lost response is not a definitive conflict')
    const partPath = firstItem.partPath
    assert.ok(f.files.has(partPath))
    assert.equal(f.stats.writes.length, 1)

    // Between attempts another file with identical bytes appears at the target.
    f.files.set('/r/a', { data: Buffer.from(DATA), ino: 999999 })
    const retried = await f.manager.retry(first.id)
    const second = await f.manager.whenSettled(retried.id)
    assert.equal(second.state, 'failed')
    assert.equal(second.error.code, 'transfer-target-changed')
    const secondItem = f.manager.tasks.get(retried.id).items[0]
    assert.equal(secondItem.targetConflict, true, 'the adopt path records the definitive conflict')
    assert.equal(f.stats.writes.length, 1)
    assert.equal(f.stats.moves.length, 2, 'first lost response + one adopt probe')
    assert.equal(f.get('/r/a').ino, 999999)

    f.files.delete(partPath)
    const retriedAgain = await f.manager.retry(retried.id)
    const third = await f.manager.whenSettled(retriedAgain.id)
    assert.equal(third.state, 'failed')
    assert.equal(third.error.code, 'transfer-target-changed')
    assert.equal(f.stats.writes.length, 1, 'the sticky conflict survives the part removal')
    assert.equal(f.stats.moves.length, 2, 'no further probe or commit is attempted')
    assert.equal(f.get('/r/a').ino, 999999)
    assert.equal(f.files.has(partPath), false)
  })

  test(`${label} upload retry adopts by digest when the temp name is gone and no conflict was decided`, async (t) => {
    let lost = true
    const f = await fixture(t, Manager, {
      rmFails: true,
      afterLink: () => {
        if (!lost) return
        lost = false
        throw Object.assign(new Error('response lost'), { code: 'ECONNRESET' })
      }
    })
    await writeFile(f.local, DATA)
    const first = await f.upload()
    assert.equal(first.state, 'failed')
    const item = f.manager.tasks.get(first.id).items[0]
    assert.equal(item.targetConflict, undefined, 'a lost response is not a definitive conflict')
    const partPath = item.partPath
    assert.equal(f.get(partPath).ino, f.get('/r/a').ino, 'the link landed as the same inode')
    f.files.delete(partPath) // the leftover temp name is removed by the user
    const retried = await f.manager.retry(first.id)
    const second = await f.manager.whenSettled(retried.id)
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.equal(f.stats.writes.length, 1, 'digest adoption never re-sends')
    assert.equal(f.stats.moves.length, 1, 'no move is issued after digest adoption')
    assert.deepEqual(f.get('/r/a').data, DATA)
    assert.equal(f.files.has(partPath), false)
  })

  test(`${label} upload still checks the target size after a successful commit`, async (t) => {
    const f = await fixture(t, Manager, {
      afterLink(files, from, to) {
        const entry = files.get(to)
        entry.data = entry.data.subarray(0, 4)
      }
    })
    await writeFile(f.local, DATA)
    const result = await f.upload()
    assert.equal(result.state, 'failed')
    assert.equal(result.error.code, 'transfer-verify-failed')
  })
}

test('legacy batch: a lost answer with landed-but-uncleaned parts finishes in the same pass', async (t) => {
  let cleanupFails = true
  const f = await fixture(t, TransferManager, {
    rmFails: () => cleanupFails,
    afterBatch: () => {
      cleanupFails = false
      throw Object.assign(new Error('response lost'), { code: 'ECONNRESET' })
    }
  })
  const others = [join(f.dir, 'b'), join(f.dir, 'c')]
  await writeFile(f.local, DATA)
  await writeFile(others[0], Buffer.from('second'))
  await writeFile(others[1], Buffer.from('third'))
  const result = await f.upload('rename', [f.local, ...others])
  assert.equal(result.state, 'done', JSON.stringify(result.error))
  assert.equal(result.files.done, 3)
  assert.equal(f.stats.batches.length, 1, 'the batch was attempted exactly once')
  assert.equal(f.stats.moves.length, 3, 'every pending item is finished by the idempotent per-file commit')
  assert.deepEqual(f.get('/r/a').data, DATA)
  assert.equal(f.get('/r/b').data.toString(), 'second')
  assert.equal(f.get('/r/c').data.toString(), 'third')
  const record = f.manager.tasks.get(result.id)
  for (const item of record.items) assert.equal(f.files.has(item.partPath), false, `the part is cleaned: ${item.name}`)
})

test('legacy batch: C answers count as committed without a second move', async (t) => {
  const f = await fixture(t, TransferManager, { rmFails: true })
  const others = [join(f.dir, 'b'), join(f.dir, 'c')]
  await writeFile(f.local, DATA)
  await writeFile(others[0], Buffer.from('second'))
  await writeFile(others[1], Buffer.from('third'))
  const result = await f.upload('rename', [f.local, ...others])
  assert.equal(result.state, 'done', JSON.stringify(result.error))
  assert.equal(result.files.done, 3)
  assert.equal(f.stats.batches.length, 1)
  assert.equal(f.stats.moves.length, 0, 'C means the target landed; no fallback move is issued')
  assert.deepEqual(f.get('/r/a').data, DATA)
})

test('legacy batch: a definitive N is sticky after its part disappears', async (t) => {
  let poisoned = false
  const f = await fixture(t, TransferManager, {
    beforeBatch(files) {
      if (poisoned) return
      poisoned = true
      // The plan saw a free name; another same-content inode takes it before
      // the batch commit runs. Only /r/a is poisoned, /r/b must still land.
      files.set('/r/a', { data: Buffer.from(DATA), ino: 999999 })
    }
  })
  const other = join(f.dir, 'b')
  await writeFile(f.local, DATA)
  await writeFile(other, Buffer.from('second'))
  const first = await f.upload('rename', [f.local, other])
  assert.equal(first.state, 'failed')
  assert.equal(first.error.code, 'transfer-target-changed')
  assert.equal(f.stats.batches.length, 1)
  assert.equal(f.get('/r/a').ino, 999999, 'the pre-existing target was not replaced')
  const record = f.manager.tasks.get(first.id)
  const conflicted = record.items.find((item) => item.targetPath === '/r/a')
  const landed = record.items.find((item) => item.targetPath === '/r/b')
  assert.equal(conflicted.targetConflict, true, 'the batch N is recorded as a definitive conflict')
  assert.equal(conflicted.committed, false)
  assert.equal(landed.committed, true, 'the other batch item still landed and is committed')
  const partPath = conflicted.partPath
  assert.ok(f.files.has(partPath))
  assert.equal(f.stats.writes.length, 2)
  assert.equal(f.stats.moves.length, 1, 'the batch N falls back to one per-file commit, which reports the definitive conflict')

  f.files.delete(partPath) // the stale part is cleaned up before the retry
  const retried = await f.manager.retry(first.id)
  const second = await f.manager.whenSettled(retried.id)
  assert.equal(second.state, 'failed')
  assert.equal(second.error.code, 'transfer-target-changed')
  assert.equal(f.stats.writes.length, 2, 'no byte is sent on the retry')
  assert.equal(f.stats.moves.length, 1, 'the sticky batch conflict is decided before any further move')
  assert.equal(f.stats.batches.length, 1, 'no second batch is attempted')
  assert.equal(f.get('/r/a').ino, 999999)
  assert.deepEqual(f.get('/r/a').data, DATA)
  assert.equal(f.files.has(partPath), false, 'the retry did not recreate the part')
  assert.deepEqual(f.get('/r/b').data, Buffer.from('second'))
})

for (const [label, Manager] of [['legacy', TransferManager], ['split', SplitManager]]) {
  test(`${label} download: a failed temp-name unlink after a successful link is only a warning`, async (t) => {
    const f = await fixture(t, Manager, {
      fs: {
        unlink: async (path) => {
          if (String(path).includes('.dsh-part-')) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
          return nodeUnlink(path)
        }
      }
    })
    f.put('/r/a', DATA)
    const result = await f.download()
    assert.equal(result.state, 'done', JSON.stringify(result.error))
    assert.equal(result.files.done, 1)
    assert.deepEqual(await readFile(f.local), DATA, 'the target is complete and visible')
    const partPath = f.manager.tasks.get(result.id).items[0].partPath
    await stat(partPath) // cleanup failed: the temp name is still there, by design only warned
    const warn = f.stats.logs.find((entry) => entry.level === 'warn')
    assert.ok(warn, 'the failed cleanup is reported as a warning')
    assert.match(warn.message, /could not remove its temp file \(EBUSY\)/u)
    assert.equal(warn.message.includes(f.dir), false, 'the warning must not leak the absolute local path')
  })

  test(`${label} download retry adopts the hard link left by a lost link response`, async (t) => {
    let lost = true
    let linkCalls = 0
    const f = await fixture(t, Manager, {
      fs: {
        link: async (from, to) => {
          linkCalls += 1
          await nodeLink(from, to)
          if (lost) {
            lost = false
            throw Object.assign(new Error('response lost'), { code: 'ECONNRESET' })
          }
        }
      }
    })
    f.put('/r/a', DATA)
    const first = await f.download()
    assert.equal(first.state, 'failed')
    const partPath = f.manager.tasks.get(first.id).items[0].partPath
    assert.equal((await stat(partPath)).ino, (await stat(f.local)).ino, 'the link landed before the response was lost')
    assert.equal(linkCalls, 1)

    const retried = await f.manager.retry(first.id)
    const second = await f.manager.whenSettled(retried.id)
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.deepEqual(await readFile(f.local), DATA)
    await assert.rejects(stat(partPath), 'the adopted retry removes the temp name')
    assert.equal(linkCalls, 1, 'the retry did not link or download again')
    assert.equal(
      f.stats.logs.some((entry) => /could not remove its temp file/u.test(entry.message)),
      false,
      'the adopted retry cleaned the temp name without a warning'
    )
  })

  test(`${label} download refuses a late same-content target with a different inode`, async (t) => {
    const f = await fixture(t, Manager)
    f.put('/r/a', DATA)
    const openRead = f.remote.openRead
    let injected = false
    f.remote.openRead = async (...args) => {
      if (!injected) {
        injected = true
        await writeFile(f.local, DATA) // same bytes, a brand-new inode
      }
      return openRead(...args)
    }
    const result = await f.download()
    assert.equal(result.state, 'failed')
    assert.equal(result.error.code, 'transfer-target-changed')
    assert.deepEqual(await readFile(f.local), DATA, 'the competing target is untouched')
    const partPath = f.manager.tasks.get(result.id).items[0].partPath
    await stat(partPath)
  })

  test(`${label} download: a definitive conflict stays sticky after its part is removed`, async (t) => {
    const f = await fixture(t, Manager)
    f.put('/r/a', DATA)
    const openRead = f.remote.openRead
    let injected = false
    f.remote.openRead = async (...args) => {
      if (!injected) {
        injected = true
        await writeFile(f.local, DATA) // same bytes, a brand-new inode
      }
      return openRead(...args)
    }
    const first = await f.download()
    assert.equal(first.state, 'failed')
    assert.equal(first.error.code, 'transfer-target-changed')
    const item = f.manager.tasks.get(first.id).items[0]
    assert.equal(item.targetConflict, true, 'the definitive link conflict is recorded on the item')
    const partPath = item.partPath
    await stat(partPath)
    const targetIno = (await stat(f.local)).ino
    const readsBefore = f.stats.reads.length

    await nodeUnlink(partPath) // the stale part is cleaned up before the retry
    const retried = await f.manager.retry(first.id)
    const second = await f.manager.whenSettled(retried.id)
    assert.equal(second.state, 'failed')
    assert.equal(second.error.code, 'transfer-target-changed')
    assert.equal(f.stats.reads.length, readsBefore, 'no byte is read or written even though only the target digest is left')
    assert.equal((await stat(f.local)).ino, targetIno, 'the other file still owns the target')
    assert.deepEqual(await readFile(f.local), DATA)
    await assert.rejects(stat(partPath), 'the retry did not recreate the part')
  })

  test(`${label} download retry adopts by digest when the temp name is gone and no conflict was decided`, async (t) => {
    let lost = true
    let linkCalls = 0
    const f = await fixture(t, Manager, {
      fs: {
        link: async (from, to) => {
          linkCalls += 1
          await nodeLink(from, to)
          if (lost) {
            lost = false
            throw Object.assign(new Error('response lost'), { code: 'ECONNRESET' })
          }
        }
      }
    })
    f.put('/r/a', DATA)
    const first = await f.download()
    assert.equal(first.state, 'failed')
    const item = f.manager.tasks.get(first.id).items[0]
    assert.equal(item.targetConflict, undefined, 'a lost response is not a definitive conflict')
    const partPath = item.partPath
    assert.equal((await stat(partPath)).ino, (await stat(f.local)).ino, 'the link landed as the same inode')
    const readsBefore = f.stats.reads.length

    await nodeUnlink(partPath) // the leftover temp name is removed by the user
    const retried = await f.manager.retry(first.id)
    const second = await f.manager.whenSettled(retried.id)
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.equal(f.stats.reads.length, readsBefore, 'digest adoption never reads the remote again')
    assert.equal(linkCalls, 1, 'digest adoption never links again')
    assert.deepEqual(await readFile(f.local), DATA)
    await assert.rejects(stat(partPath))
  })
}

// ── 4. host-core files-access：同一三态脚本 ────────────────────────────────

function hostCoreAccess(platform, respond) {
  const host = { id: 'h-core', kind: 'ssh' }
  const commands = []
  const target = {
    kind: () => 'ssh',
    async exec(_, command) {
      const script = String(command)
      commands.push(script)
      if (script === 'uname -s') return { code: 0, stdout: platform === 'windows' ? 'MINGW64_NT-10.0\n' : 'Linux\n', stderr: '' }
      if (script === 'cmd /c ver') return { code: 1, stdout: '', stderr: '' }
      return respond(script)
    },
    async run() { return { code: 0, stdout: '', stderr: '' } },
    async listDirs() { return [] },
    async readFile() { return '' },
    async writeFile() {}
  }
  const access = createFilesAccess({
    store: { root: join(tmpdir(), 'files-access-atomic'), host: (id) => (id === host.id ? host : null) },
    ssh: { client: async () => ({}) },
    target,
    remote: { resolveRemotePath: async (_, path) => path, hostHome: async () => '/home/u' },
    ready: async () => {}
  })
  return { access, commands }
}

const CORE_EXCLUSIVE = "if ln -T -- '/r/a.part' '/r/a' 2>/dev/null || [ '/r/a.part' -ef '/r/a' ]; then if rm -- '/r/a.part' 2>/dev/null; then printf Y; else printf C; fi; else printf N; fi"

test('host-core no-clobber move sends the three-state POSIX script and accepts Y or C as landed', async () => {
  for (const stdout of ['Y\n', 'C']) {
    const { access, commands } = hostCoreAccess('posix', () => ({ code: 0, stdout, stderr: '' }))
    await access.moveIntoPlace({ hostId: 'h-core', from: '/r/a.part', to: '/r/a', noClobber: true })
    const moves = commands.filter((command) => command.startsWith('if ln -T -- '))
    assert.equal(moves.length, 1)
    assert.equal(moves[0], CORE_EXCLUSIVE)
    await access.dispose()
  }
})

test('host-core no-clobber move maps N, a non-zero exit and unreadable output correctly', async () => {
  const n = hostCoreAccess('posix', () => ({ code: 0, stdout: 'N', stderr: '' }))
  await assert.rejects(
    n.access.moveIntoPlace({ hostId: 'h-core', from: '/r/a.part', to: '/r/a', noClobber: true }),
    (error) => {
      assert.equal(error.code, 'transfer-target-changed')
      assert.equal(error.definitive, true)
      return true
    }
  )
  await n.access.dispose()

  const failed = hostCoreAccess('posix', () => ({ code: 1, stdout: '', stderr: 'boom' }))
  await assert.rejects(
    failed.access.moveIntoPlace({ hostId: 'h-core', from: '/r/a.part', to: '/r/a', noClobber: true }),
    (error) => {
      assert.equal(error.code, 'transfer-target-changed')
      assert.equal(error.definitive, true)
      return true
    }
  )
  await failed.access.dispose()

  const garbage = hostCoreAccess('posix', () => ({ code: 0, stdout: '?', stderr: '' }))
  await assert.rejects(
    garbage.access.moveIntoPlace({ hostId: 'h-core', from: '/r/a.part', to: '/r/a', noClobber: true }),
    (error) => {
      assert.equal(error.code, undefined)
      assert.notEqual(error.definitive, true)
      return true
    }
  )
  await garbage.access.dispose()
})

test('host-core no-clobber move keeps the single atomic Windows Move and does not read a token there', async () => {
  const ok = hostCoreAccess('windows', () => ({ code: 0, stdout: '', stderr: '' }))
  await ok.access.moveIntoPlace({ hostId: 'h-core', from: '/r/a.part', to: '/r/a', noClobber: true })
  const move = ok.commands.find((command) => command.startsWith('powershell -NoProfile -NonInteractive -EncodedCommand '))
  assert.ok(move, 'Windows still uses one encoded [IO.File]::Move command')
  await ok.access.dispose()

  const no = hostCoreAccess('windows', () => ({ code: 1, stdout: '', stderr: '' }))
  await assert.rejects(
    no.access.moveIntoPlace({ hostId: 'h-core', from: '/r/a.part', to: '/r/a', noClobber: true }),
    (error) => {
      assert.equal(error.code, 'transfer-target-changed')
      return true
    }
  )
  await no.access.dispose()
})
