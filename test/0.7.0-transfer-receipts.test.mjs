// 0.7.0：传输提交回执（transfer receipts）。
//
// 背景：上传/下载已经提交成功，但回复在回程丢了（或 DSH 重启了）。客户端重试
// 同一个文件时，旧逻辑只认「目标名已存在」——于是它把刚写好的文件当成别人的
// 文件，改写成 `a (1).txt`，或者报冲突。反过来，如果只看「内容一样」就认作
// 自己的，又会把别人写的同内容文件吞掉。
//
// 契约：提交成功后写一张本地回执（插件状态目录，0600，原子写），记下方向、
// 主机、目标名、临时名、dev/ino/size/sha256、状态（committed / cleanup-pending）。
// 重试时：
//   - 回执还在、目标的 dev/ino/size/sha 全一致 → 直接算成功，不重传；
//   - 目标被替换或消失 → 丢掉回执，回到正常冲突/重传判断（同内容不同 inode
//     绝不算自己的）；
//   - 已提交但临时名没删掉 → 保留 cleanup-pending，下次传输再试；只有目标仍是
//     同一个 inode 才删临时名；绝不自动删目标；
//   - 回执有数量上限与过期时间。
// 同一套行为同时覆盖 legacy（lib/transfer.js）与拆分包（packages/files/transfer.js）。
//
// 测试分五层：回执存储本身、legacy/split 上传、legacy/split 下载、写失败降级、
// host-core 的 identity 读取与路由接线。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, unlink as nodeUnlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'

import { TransferManager, createSshRemote } from '../lib/transfer.js'
import { TransferReceiptStore, receiptIdentity, sameReceiptFile, transferReceiptKey } from '../lib/transfer-receipts.js'
import { TransferManager as SplitManager } from '../packages/files/transfer.js'
import { createFilesAccess } from '../packages/host-core/files-access.js'
import { registerFileRoutes } from '../lib/routes/files.js'

const HOST = { id: 'h-receipts' }
const DATA = Buffer.from('receipt-payload-0123456789')
const SHA = createHash('sha256').update(DATA).digest('hex')

const isWindows = process.platform === 'win32'

function receiptFixture(overrides = {}) {
  return {
    direction: 'upload',
    hostId: HOST.id,
    targetPath: '/r/a.txt',
    targetName: 'a.txt',
    targetDir: '/r',
    partPath: '/r/a.txt.dsh-part-abcd1234',
    partName: 'a.txt.dsh-part-abcd1234',
    dev: '7',
    ino: '41',
    size: DATA.length,
    sha256: SHA,
    status: 'committed',
    ...overrides
  }
}

// ── 1. 回执存储：原子写、0600、重载、TTL 与容量 ──────────────────────────

test('receipt store writes one private atomic JSON file per target and reloads it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'transfer-receipts-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'receipts')
  const clock = 1_000_000
  const store = new TransferReceiptStore({ dir, now: () => clock, limits: { maxReceipts: 8, ttlMs: 60_000 } })
  const stored = await store.put(receiptFixture())
  assert.equal(stored.key, transferReceiptKey('upload', HOST.id, '/r/a.txt'))

  const names = await readdir(dir)
  assert.deepEqual(names, [`${stored.key}.json`], 'exactly one final file, no temp name left behind')
  const raw = JSON.parse(await readFile(join(dir, names[0]), 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.direction, 'upload')
  assert.equal(raw.hostId, HOST.id)
  assert.equal(raw.targetPath, '/r/a.txt')
  assert.equal(raw.targetName, 'a.txt')
  assert.equal(raw.targetDir, '/r')
  assert.equal(raw.partPath, '/r/a.txt.dsh-part-abcd1234')
  assert.equal(raw.partName, 'a.txt.dsh-part-abcd1234')
  assert.equal(raw.dev, '7')
  assert.equal(raw.ino, '41')
  assert.equal(raw.size, DATA.length)
  assert.equal(raw.sha256, SHA)
  assert.equal(raw.status, 'committed')
  assert.ok(Number.isFinite(Date.parse(raw.createdAt)))
  assert.ok(Number.isFinite(Date.parse(raw.updatedAt)))
  if (!isWindows) {
    const info = await stat(join(dir, names[0]))
    assert.equal(info.mode & 0o777, 0o600, 'a receipt names local paths, so it is owner-only')
  }

  // A fresh process (new store object, same directory) sees the same record.
  const reloaded = new TransferReceiptStore({ dir, now: () => clock, limits: { maxReceipts: 8, ttlMs: 60_000 } })
  const list = await reloaded.list()
  assert.equal(list.length, 1)
  assert.equal(list[0].ino, '41')
  assert.equal(list[0].sha256, SHA)
  const got = await reloaded.get('upload', HOST.id, '/r/a.txt')
  assert.equal(got.targetName, 'a.txt')
  assert.equal(await reloaded.get('download', HOST.id, '/r/a.txt'), null)

  // Corrupt files and unrelated names are ignored, never fatal.
  await writeFile(join(dir, `${'a'.repeat(64)}.json`), '{not json')
  await writeFile(join(dir, 'notes.txt'), 'ignore me')
  const third = new TransferReceiptStore({ dir, now: () => clock, limits: { maxReceipts: 8, ttlMs: 60_000 } })
  assert.equal((await third.list()).length, 1)
})

test('receipt store enforces capacity (oldest evicted) and TTL (expired removed from disk)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'transfer-receipts-prune-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'receipts')
  let clock = 2_000_000
  const store = new TransferReceiptStore({ dir, now: () => clock, limits: { maxReceipts: 2, ttlMs: 1_000 } })
  const a = await store.put(receiptFixture({ targetPath: '/r/a.txt', targetName: 'a.txt' }))
  clock += 10
  const b = await store.put(receiptFixture({ targetPath: '/r/b.txt', targetName: 'b.txt' }))
  clock += 10
  const c = await store.put(receiptFixture({ targetPath: '/r/c.txt', targetName: 'c.txt' }))

  const afterCap = (await store.list()).map((record) => record.targetName).sort()
  assert.deepEqual(afterCap, ['b.txt', 'c.txt'], 'the oldest receipt is evicted when the cap is exceeded')
  assert.equal(await store.get('upload', HOST.id, '/r/a.txt'), null)
  const namesAfterCap = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort()
  assert.deepEqual(namesAfterCap, [`${b.key}.json`, `${c.key}.json`], 'the evicted receipt file is deleted too')

  // Updating a receipt keeps it alive; an untouched one expires after the TTL.
  clock += 900
  await store.put({ ...receiptFixture({ targetPath: '/r/b.txt', targetName: 'b.txt' }), status: 'cleanup-pending' })
  clock += 200
  assert.deepEqual((await store.list()).map((record) => record.targetName), ['b.txt'], 'c.txt expired, b.txt was refreshed')
  assert.equal((await readdir(dir)).filter((name) => name.endsWith('.json')).length, 1)

  clock += 5_000
  assert.deepEqual(await store.list(), [])
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.json')), [], 'expired receipt files are removed')
  // A stale a-version file is never resurrected.
  assert.equal(await store.get('upload', HOST.id, '/r/c.txt'), null)
})

test('receipt store validates records and keeps dev/ino as strings', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'transfer-receipts-validate-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new TransferReceiptStore({ dir: join(root, 'r'), now: () => 1234 })
  await assert.rejects(() => store.put(receiptFixture({ sha256: 'not-a-digest' })), /Invalid transfer receipt/u)
  const stored = await store.put(receiptFixture({ dev: 7n, ino: 9007199254740993n }))
  assert.equal(stored.dev, '7')
  assert.equal(stored.ino, '9007199254740993', '64-bit inode numbers must not lose precision')
  assert.equal(typeof stored.ino, 'string')
  // ino 0 is the filesystem saying "I cannot tell", never a shared identity.
  assert.equal(receiptIdentity({ dev: '7', ino: 0, size: 3 }), null)
  assert.equal(sameReceiptFile({ dev: '7', ino: '0', size: 3 }, { dev: '7', ino: '0', size: 3 }), false)
  assert.equal(sameReceiptFile({ dev: '7', ino: '41', size: 3 }, { dev: '7', ino: '42', size: 3 }), false)
})

// ── 2. Manager 夹具：真实本地 fs + 内存远端（带 dev/ino） ──────────────────

async function fixture(t, Manager, hooks = {}) {
  const root = await mkdtemp(join(tmpdir(), 'transfer-receipts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state')
  const receiptsDir = join(stateDir, 'transfer-receipts')
  const scratchDir = join(stateDir, 'edit')
  await mkdir(stateDir, { recursive: true })
  if (hooks.blockReceipts === true) await writeFile(receiptsDir, 'not a directory')
  const localDir = join(root, 'local')
  const downloadDir = join(root, 'downloads')
  await mkdir(localDir, { recursive: true })
  await mkdir(downloadDir, { recursive: true })

  const files = new Map()
  let nextIno = 100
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
  const unlinkFails = () => (typeof hooks.unlinkFails === 'function' ? hooks.unlinkFails() === true : hooks.unlinkFails === true)
  const stats = { writes: [], moves: [], opens: [], readBytes: 0, logs: [] }
  const log = (level, message) => stats.logs.push({ level, message })

  // POSIX no-clobber model: link-or-fail (same inode is idempotent), rm is
  // post-commit cleanup. C = landed but the temp name survives.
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
      const entry = get(path)
      return { size: entry.data.length, dir: false, mode: 0o644 }
    },
    async exists(_, path) { return files.has(path) },
    async unlink(_, path) {
      if (!files.has(path)) throw Object.assign(new Error('no such file'), { code: 2 })
      files.delete(path)
    },
    async identify(_, path) {
      const entry = get(path)
      return { dev: '7', ino: String(entry.ino), size: entry.data.length }
    },
    async openRead(_, path, { start = 0 } = {}) {
      stats.opens.push(path)
      const bytes = get(path).data.subarray(start)
      stats.readBytes += bytes.length
      const stream = Readable.from([bytes])
      return { stream, close: () => stream.destroy() }
    },
    async openWrite(_, path, { flags }) {
      stats.writes.push({ path, flags })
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

  const core = {
    files: {
      async stat(request) {
        const info = await remote.stat(HOST, request.path)
        if (request.identity !== true) return info
        const id = await remote.identify(HOST, request.path)
        return { ...info, dev: id.dev, ino: id.ino }
      },
      openReadStream: ({ path, start }) => remote.openRead(HOST, path, { start }),
      openWriteStream: ({ path, flags }) => remote.openWrite(HOST, path, { flags }),
      moveIntoPlace: ({ from, to, noClobber }) => remote.moveIntoPlace(HOST, from, to, { noClobber }),
      unlink: ({ path }) => remote.unlink(HOST, path),
      localScratchRoot: async () => scratchDir
    }
  }
  core.files.moveIntoPlace.noClobber = true

  const fs = {
    async unlink(path) {
      if (unlinkFails()) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return await nodeUnlink(path)
    }
  }

  const managers = []
  t.after(async () => {
    for (const manager of managers) {
      try { await manager.dispose?.() } catch { /* already disposed */ }
    }
  })
  const make = () => {
    const manager = Manager === TransferManager
      ? new TransferManager({ remote, fs, log, receiptsDir })
      : new SplitManager({ core, fs, log })
    managers.push(manager)
    return manager
  }
  const upload = async (manager, conflict = 'rename', localPaths = [join(localDir, 'a.txt')]) =>
    await manager.whenSettled((await manager.enqueueUpload({ host: HOST, hostId: HOST.id, remoteDir: '/r', localPaths, conflict })).id)
  const download = async (manager, conflict = 'rename', remotePaths = ['/r/src.bin']) =>
    await manager.whenSettled((await manager.enqueueDownload({ host: HOST, hostId: HOST.id, remotePaths, localDir: downloadDir, conflict })).id)

  const readReceipts = async () => {
    let names = []
    try { names = await readdir(receiptsDir) } catch { return [] }
    const out = []
    for (const name of names.filter((item) => item.endsWith('.json')).sort()) {
      try { out.push(JSON.parse(await readFile(join(receiptsDir, name), 'utf8'))) } catch { /* corrupt */ }
    }
    return out
  }
  const findReceipt = async (direction, targetPath) =>
    (await readReceipts()).find((record) => record.direction === direction && record.targetPath === targetPath) ?? null

  return {
    root, stateDir, receiptsDir, scratchDir, localDir, downloadDir, files, stats, remote, core, fs,
    manager: make(), make, upload, download, put, get, readReceipts, findReceipt
  }
}

// ── 3. 上传：写回执、重启后采用、目标被替换/消失 ──────────────────────────

for (const [label, Manager] of [['legacy', TransferManager], ['split', SplitManager]]) {
  test(`${label} upload: commit writes a receipt; a fresh manager adopts it after a restart without re-sending`, async (t) => {
    const f = await fixture(t, Manager)
    const local = join(f.localDir, 'a.txt')
    await writeFile(local, DATA)
    const first = await f.upload(f.manager, 'rename', [local])
    assert.equal(first.state, 'done', JSON.stringify(first.error))
    assert.equal(first.files.done, 1)

    const receipt = await f.findReceipt('upload', '/r/a.txt')
    assert.ok(receipt, 'a successful upload must leave a receipt')
    assert.equal(receipt.direction, 'upload')
    assert.equal(receipt.hostId, HOST.id)
    assert.equal(receipt.targetPath, '/r/a.txt')
    assert.equal(receipt.targetName, 'a.txt')
    assert.equal(receipt.targetDir, '/r')
    assert.match(receipt.partName, /\.dsh-part-[a-z0-9]+$/u)
    assert.equal(receipt.partPath, `/r/${receipt.partName}`)
    assert.equal(receipt.dev, '7')
    assert.equal(receipt.ino, String(f.get('/r/a.txt').ino), 'the receipt records the committed inode')
    assert.equal(receipt.size, DATA.length)
    assert.equal(receipt.sha256, SHA)
    assert.equal(receipt.status, 'committed')
    assert.equal(f.files.has(receipt.partPath), false, 'the temp name is gone after a clean commit')
    assert.deepEqual(f.get('/r/a.txt').data, DATA)
    const writesAfterFirst = f.stats.writes.length
    const movesAfterFirst = f.stats.moves.length
    const committedIno = f.get('/r/a.txt').ino

    const restarted = f.make()
    const second = await f.upload(restarted, 'rename', [local])
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.equal(second.files.done, 1)
    assert.equal(second.progress.transferredBytes, DATA.length, 'an adopted file counts as transferred, not as pending')
    assert.equal(f.stats.writes.length, writesAfterFirst, 'no byte may be re-sent for a receipt-proven commit')
    assert.equal(f.stats.moves.length, movesAfterFirst, 'no move may be attempted either')
    assert.equal(f.get('/r/a.txt').ino, committedIno, 'the original target is untouched')
    assert.equal(f.files.has('/r/a (1).txt'), false, 'the retry must not rename around its own file')
    assert.equal(f.files.size, 1)
    assert.equal((await f.findReceipt('upload', '/r/a.txt')).status, 'committed')
  })

  test(`${label} upload: a same-content target with a different inode is not ours — drop the receipt and rename`, async (t) => {
    const f = await fixture(t, Manager)
    const local = join(f.localDir, 'a.txt')
    await writeFile(local, DATA)
    assert.equal((await f.upload(f.manager, 'rename', [local])).state, 'done')
    // Somebody else's file with identical bytes replaces the target.
    f.put('/r/a.txt', DATA, 999_999)

    const restarted = f.make()
    const second = await f.upload(restarted, 'rename', [local])
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.equal(f.get('/r/a.txt').ino, 999_999, 'the other file keeps its name and inode')
    assert.deepEqual(f.get('/r/a.txt').data, DATA)
    assert.equal(f.files.has('/r/a (1).txt'), true, 'the retry falls back to ordinary rename planning')
    assert.notEqual(f.get('/r/a (1).txt').ino, 999_999)
    assert.deepEqual(f.get('/r/a (1).txt').data, DATA)
    assert.equal(f.stats.writes.length, 2, 'the file is genuinely sent again')
    assert.equal(await f.findReceipt('upload', '/r/a.txt'), null, 'the stale receipt is dropped')
    assert.ok(await f.findReceipt('upload', '/r/a (1).txt'), 'the new commit gets its own receipt')
    assert.equal((await f.readReceipts()).length, 1)
  })

  test(`${label} upload: a vanished target drops the receipt and re-sends to the planned name`, async (t) => {
    const f = await fixture(t, Manager)
    const local = join(f.localDir, 'a.txt')
    await writeFile(local, DATA)
    assert.equal((await f.upload(f.manager, 'rename', [local])).state, 'done')
    const oldIno = f.get('/r/a.txt').ino
    f.files.delete('/r/a.txt')

    const restarted = f.make()
    const second = await f.upload(restarted, 'rename', [local])
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.equal(f.files.has('/r/a.txt'), true, 'the normal planner reuses the free name')
    assert.notEqual(f.get('/r/a.txt').ino, oldIno)
    assert.deepEqual(f.get('/r/a.txt').data, DATA)
    assert.equal(f.stats.writes.length, 2)
    const receipt = await f.findReceipt('upload', '/r/a.txt')
    assert.ok(receipt)
    assert.equal(receipt.ino, String(f.get('/r/a.txt').ino), 'the receipt now describes the new commit')
  })

  test(`${label} upload: with no receipt at all a retry falls back to the ordinary conflict rules`, async (t) => {
    const f = await fixture(t, Manager)
    const local = join(f.localDir, 'a.txt')
    await writeFile(local, DATA)
    assert.equal((await f.upload(f.manager, 'rename', [local])).state, 'done')
    const committedIno = f.get('/r/a.txt').ino
    await rm(f.receiptsDir, { recursive: true, force: true })

    const restarted = f.make()
    const second = await f.upload(restarted, 'rename', [local])
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.equal(f.get('/r/a.txt').ino, committedIno, 'without proof the existing target is left alone')
    assert.ok(f.files.has('/r/a (1).txt'), 'and the retry plans a fresh name like any other conflict')
    assert.equal(f.stats.writes.length, 2)
    assert.ok(await f.findReceipt('upload', '/r/a (1).txt'), 'a fresh receipt is written for the new commit')
  })

  test(`${label} upload: cleanup-pending receipt retries temp removal after a restart, without re-sending`, async (t) => {
    let cleanupFails = true
    const f = await fixture(t, Manager, { rmFails: () => cleanupFails })
    const local = join(f.localDir, 'a.txt')
    await writeFile(local, DATA)
    const first = await f.upload(f.manager, 'rename', [local])
    assert.equal(first.state, 'done', 'a leftover temp name is post-commit garbage, not a failed transfer')
    const pending = await f.findReceipt('upload', '/r/a.txt')
    assert.equal(pending.status, 'cleanup-pending')
    assert.ok(f.files.has(pending.partPath), 'the temp name is still there')
    assert.equal(f.get(pending.partPath).ino, f.get('/r/a.txt').ino, 'the temp name is a hard link of our target')
    const ino = f.get('/r/a.txt').ino

    cleanupFails = false
    const restarted = f.make()
    const second = await f.upload(restarted, 'rename', [local])
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.equal(f.files.has(pending.partPath), false, 'the next transfer retries and succeeds at removing the temp name')
    assert.equal(f.get('/r/a.txt').ino, ino, 'the target is never deleted or replaced')
    assert.deepEqual(f.get('/r/a.txt').data, DATA)
    assert.equal((await f.findReceipt('upload', '/r/a.txt')).status, 'committed')
    assert.equal(f.stats.writes.length, 1, 'cleanup retry sends nothing')
    assert.equal(f.stats.moves.length, 1)
  })

  test(`${label} upload: a cleanup-pending receipt never deletes a temp name after the target was replaced`, async (t) => {
    let cleanupFails = true
    const f = await fixture(t, Manager, { rmFails: () => cleanupFails })
    const local = join(f.localDir, 'a.txt')
    await writeFile(local, DATA)
    assert.equal((await f.upload(f.manager, 'rename', [local])).state, 'done')
    const pending = await f.findReceipt('upload', '/r/a.txt')
    assert.equal(pending.status, 'cleanup-pending')
    const orphanPart = pending.partPath
    assert.ok(f.files.has(orphanPart))

    // The target is replaced by another file with the same bytes and a new inode.
    f.put('/r/a.txt', DATA, 999_999)
    cleanupFails = false
    const restarted = f.make()
    const second = await f.upload(restarted, 'rename', [local])
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.ok(f.files.has(orphanPart), 'the temp name is not ours to delete once the target inode changed')
    assert.equal(f.get('/r/a.txt').ino, 999_999, 'the replaced target is left alone')
    assert.ok(f.files.has('/r/a (1).txt'), 'the transfer lands under a fresh name')
    assert.equal(await f.findReceipt('upload', '/r/a.txt'), null)
    assert.ok(await f.findReceipt('upload', '/r/a (1).txt'))
  })
}

// ── 4. 下载：回执、重启采用、cleanup-pending、目标替换 ────────────────────

for (const [label, Manager] of [['legacy', TransferManager], ['split', SplitManager]]) {
  test(`${label} download: commit writes a receipt; a restart adopts it without re-reading the source twice`, async (t) => {
    const f = await fixture(t, Manager)
    f.put('/r/src.bin', DATA)
    const first = await f.download(f.manager, 'rename')
    assert.equal(first.state, 'done', JSON.stringify(first.error))
    const target = join(f.downloadDir, 'src.bin')
    const localStat = await stat(target)
    const receipt = await f.findReceipt('download', target)
    assert.ok(receipt, 'a successful download must leave a receipt')
    assert.equal(receipt.direction, 'download')
    assert.equal(receipt.hostId, HOST.id)
    assert.equal(receipt.targetPath, target)
    assert.equal(receipt.targetName, 'src.bin')
    assert.equal(receipt.targetDir, f.downloadDir)
    assert.match(receipt.partName, /\.dsh-part-[a-z0-9]+$/u)
    assert.equal(receipt.dev, String(localStat.dev))
    assert.equal(receipt.ino, String(localStat.ino))
    assert.equal(receipt.size, DATA.length)
    assert.equal(receipt.sha256, SHA)
    assert.equal(receipt.status, 'committed')
    assert.equal(f.files.has('/r/src (1).bin'), false)
    const opensAfterFirst = f.stats.opens.length
    const bytesAfterFirst = f.stats.readBytes

    const restarted = f.make()
    const second = await f.download(restarted, 'rename')
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.equal(second.progress.transferredBytes, DATA.length)
    const after = await stat(target)
    assert.equal(after.ino, localStat.ino, 'the original local target is untouched')
    assert.equal(await stat(join(f.downloadDir, 'src (1).bin')).then(() => true, () => false), false, 'no renamed duplicate')
    assert.equal(f.stats.opens.length - opensAfterFirst, 1, 'only one read: hashing the remote source to confirm the receipt')
    assert.equal(f.stats.readBytes - bytesAfterFirst, DATA.length, 'the file is not streamed again')
  })

  test(`${label} download: a same-content local target with a new inode is not ours — drop the receipt and rename`, async (t) => {
    const f = await fixture(t, Manager)
    f.put('/r/src.bin', DATA)
    assert.equal((await f.download(f.manager, 'rename')).state, 'done')
    const target = join(f.downloadDir, 'src.bin')
    // Replace the local target with the same bytes but a different inode.
    const other = join(f.downloadDir, 'other.tmp')
    await writeFile(other, DATA)
    await rename(other, target)

    const restarted = f.make()
    const second = await f.download(restarted, 'rename')
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    const renamed = join(f.downloadDir, 'src (1).bin')
    assert.equal(await readFile(renamed).then((bytes) => bytes.toString()), DATA.toString())
    assert.equal(await f.findReceipt('download', target), null, 'the stale receipt is dropped')
    assert.ok(await f.findReceipt('download', renamed), 'the new commit gets its own receipt')
    assert.equal((await f.readReceipts()).length, 1)
  })

  test(`${label} download: a vanished local target drops the receipt and is downloaded again`, async (t) => {
    const f = await fixture(t, Manager)
    f.put('/r/src.bin', DATA)
    assert.equal((await f.download(f.manager, 'rename')).state, 'done')
    const target = join(f.downloadDir, 'src.bin')
    const old = await stat(target)
    const oldReceipt = await f.findReceipt('download', target)
    assert.ok(oldReceipt, 'the first download leaves a receipt')
    assert.equal(oldReceipt.ino, String(old.ino))

    // Keep the old inode occupied while the retry runs. On Linux an unlinked
    // inode is handed out again almost immediately, so without this a freshly
    // created file can legitimately have the same ino as the deleted one and
    // "the new file is a different object" could not be observed. POSIX
    // forbids reusing an inode while any open descriptor still refers to it;
    // on Windows the open handle keeps the delete-pending file record alive
    // as well (the unlink itself still succeeds and the path is gone).
    const held = await open(target, 'r')
    try {
      await nodeUnlink(target)
      assert.equal(await stat(target).then(() => true, () => false), false, 'the local target really vanished')
      const opensBefore = f.stats.opens.length
      const bytesBefore = f.stats.readBytes

      const restarted = f.make()
      const second = await f.download(restarted, 'rename')
      assert.equal(second.state, 'done', JSON.stringify(second.error))
      const fresh = await stat(target)
      assert.notEqual(fresh.ino, old.ino, 'the held old inode cannot be reused by the new file')
      assert.equal(await readFile(target).then((bytes) => bytes.toString()), DATA.toString())

      // The old receipt was not adopted. An adopted receipt is trusted after
      // one read (hashing the source to compare); a real re-download streams
      // the file into the new target and verifies it again, so it reads more.
      assert.ok(f.stats.opens.length - opensBefore >= 2, 'the source is hashed and streamed again instead of adopting the receipt')
      assert.ok(f.stats.readBytes - bytesBefore >= 2 * DATA.length, 'the file is transferred again, not just hashed')
      const receipt = await f.findReceipt('download', target)
      assert.ok(receipt, 'the re-download writes a fresh receipt')
      assert.equal(receipt.status, 'committed')
      assert.equal(receipt.dev, String(fresh.dev))
      assert.equal(receipt.ino, String(fresh.ino), 'the new receipt describes the new file, not the vanished one')
      assert.equal(receipt.size, DATA.length)
      assert.equal(receipt.sha256, SHA)
      assert.equal((await f.readReceipts()).length, 1, 'only the fresh receipt remains')
    } finally {
      await held.close()
    }
  })

  test(`${label} download: a failed temp unlink keeps a cleanup-pending receipt; a restart retries only while the target is the same inode`, async (t) => {
    let cleanupFails = true
    const f = await fixture(t, Manager, { unlinkFails: () => cleanupFails })
    f.put('/r/src.bin', DATA)
    const first = await f.download(f.manager, 'rename')
    assert.equal(first.state, 'done', 'a temp name that could not be removed is only a warning')
    const target = join(f.downloadDir, 'src.bin')
    const pending = await f.findReceipt('download', target)
    assert.equal(pending.status, 'cleanup-pending')
    const targetIno = (await stat(target)).ino
    assert.ok(pending.partPath.startsWith(f.downloadDir))
    const partStat = await stat(pending.partPath)
    assert.equal(partStat.ino, targetIno, 'the leftover temp name is a hard link of the target')

    cleanupFails = false
    const restarted = f.make()
    const opensBefore = f.stats.opens.length
    const second = await f.download(restarted, 'rename')
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.equal(await stat(pending.partPath).then(() => true, () => false), false, 'the next transfer removes the temp name')
    assert.equal((await stat(target)).ino, targetIno, 'the target is never deleted')
    assert.equal((await f.findReceipt('download', target)).status, 'committed')
    assert.equal(f.stats.opens.length - opensBefore, 1, 'cleanup retry only hashes the source once for the adoption check')
    assert.equal(await stat(join(f.downloadDir, 'src (1).bin')).then(() => true, () => false), false)
  })

  test(`${label} download: a cleanup-pending receipt leaves the temp name alone after the target was replaced`, async (t) => {
    let cleanupFails = true
    const f = await fixture(t, Manager, { unlinkFails: () => cleanupFails })
    f.put('/r/src.bin', DATA)
    assert.equal((await f.download(f.manager, 'rename')).state, 'done')
    const target = join(f.downloadDir, 'src.bin')
    const pending = await f.findReceipt('download', target)
    assert.equal(pending.status, 'cleanup-pending')
    const orphanPart = pending.partPath
    const other = join(f.downloadDir, 'replacement.tmp')
    await writeFile(other, DATA)
    await rename(other, target)
    const replaced = await stat(target)
    assert.notEqual(replaced.ino, (await stat(orphanPart)).ino)

    cleanupFails = false
    const restarted = f.make()
    const second = await f.download(restarted, 'rename')
    assert.equal(second.state, 'done', JSON.stringify(second.error))
    assert.equal(await stat(orphanPart).then(() => true, () => false), true, 'the orphan temp name is not deleted once the target inode changed')
    assert.equal((await stat(target)).ino, replaced.ino, 'the replaced target is left alone')
    const renamed = join(f.downloadDir, 'src (1).bin')
    assert.equal(await readFile(renamed).then((bytes) => bytes.toString()), DATA.toString())
    assert.equal(await f.findReceipt('download', target), null)
    assert.ok(await f.findReceipt('download', renamed))
  })
}

// ── 5. 回执写失败不影响已提交的传输；路由接线 ────────────────────────────

for (const [label, Manager] of [['legacy', TransferManager], ['split', SplitManager]]) {
  test(`${label} upload: an unwritable receipt directory only warns; the committed file stays committed`, async (t) => {
    const f = await fixture(t, Manager, { blockReceipts: true })
    const local = join(f.localDir, 'a.txt')
    await writeFile(local, DATA)
    const first = await f.upload(f.manager, 'rename', [local])
    assert.equal(first.state, 'done', JSON.stringify(first.error))
    assert.deepEqual(f.get('/r/a.txt').data, DATA)
    assert.equal(f.files.size, 1)
    assert.ok(
      f.stats.logs.some((entry) => entry.level === 'warn' && /could not write its receipt/u.test(entry.message)),
      'the failure is logged as a warning'
    )
  })
}

test('legacy route registration wires the receipt directory under the plugin state root', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'transfer-receipts-routes-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = []
  const logs = []
  registerFileRoutes({
    route: () => {},
    ctx: {},
    store: { root, host: () => null },
    pool: {},
    manager: {},
    jobs: {},
    bridge: {},
    transfer: { attachReceipts: (options) => calls.push(options) },
    log: (level, message) => logs.push({ level, message })
  })
  assert.deepEqual(calls, [{ dir: join(root, 'transfer-receipts') }])
  assert.deepEqual(logs, [])

  const failed = []
  registerFileRoutes({
    route: () => {},
    ctx: {},
    store: { root, host: () => null },
    pool: {},
    manager: {},
    jobs: {},
    bridge: {},
    transfer: { attachReceipts: () => { throw new Error('state dir is read-only') } },
    log: (level, message) => failed.push({ level, message })
  })
  assert.equal(failed.length, 1)
  assert.equal(failed[0].level, 'warn')
  assert.match(failed[0].message, /transfer receipts unavailable/u)
})

// ── 6. host-core：identity 读取与 createSshRemote.identify ────────────────

test('host-core stat(identity:true) adds dev/ino from one POSIX stat; plain stat stays unchanged', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'transfer-receipts-access-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const commands = []
  const host = { id: 'h-wsl', kind: 'wsl' }
  const target = {
    kind: () => 'wsl',
    async exec(_host, command) {
      commands.push(String(command))
      if (String(command).startsWith("stat -c '%s|%Y|%a|%F'")) {
        return { code: 0, stdout: `${DATA.length}|1700000000|644|regular file\n`, stderr: '' }
      }
      if (String(command).startsWith("stat -c '%d|%i|%s'")) {
        return { code: 0, stdout: '42|777|24\n', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: '' }
    },
    async run() { return { code: 1, stdout: '', stderr: '' } },
    async listDirs() { return [] },
    async readFile() { return '' },
    async writeFile() {}
  }
  const access = createFilesAccess({
    store: { root, host: () => host },
    ssh: { client: async () => { throw new Error('not used') } },
    target,
    remote: { resolveRemotePath: async (_host, path) => path, hostHome: async () => '/home/u' },
    ready: Promise.resolve(),
    log: () => {}
  })

  const plain = await access.stat({ hostId: 'h-wsl', path: '/work/data.txt' })
  assert.equal(plain.size, DATA.length)
  assert.equal('dev' in plain, false, 'the existing DTO field set is unchanged without the identity request')
  assert.equal('ino' in plain, false)
  assert.equal(commands.some((command) => command.startsWith("stat -c '%d|%i|%s'")), false, 'no extra round trip for an ordinary stat')

  const identified = await access.stat({ hostId: 'h-wsl', path: '/work/data.txt', identity: true })
  assert.equal(identified.dev, '42')
  assert.equal(identified.ino, '777')
  assert.equal(identified.size, DATA.length)
  assert.equal(identified.path, '/work/data.txt')
  const identityCommands = commands.filter((command) => command.startsWith("stat -c '%d|%i|%s'"))
  assert.equal(identityCommands.length, 1)
  assert.match(identityCommands[0], /stat -c '%d\|%i\|%s' --/u)
  assert.match(identityCommands[0], /\/work\/data\.txt/u)
})

test('createSshRemote.identify asks the POSIX shell for dev|ino|size and returns null when it cannot know', async () => {
  const commands = []
  const targets = {
    async exec(host, command) {
      commands.push(String(command))
      if (String(command) === 'uname -s') return { code: 0, stdout: 'Linux\n', stderr: '' }
      if (String(command).includes("stat -c '%d|%i|%s'")) return { code: 0, stdout: '42|777|24\n', stderr: '' }
      return { code: 1, stdout: '', stderr: '' }
    }
  }
  const remote = createSshRemote({ targets })
  const identity = await remote.identify(HOST, '/r/a b.txt')
  assert.deepEqual(identity, { dev: '42', ino: '777', size: 24 })
  const statCommand = commands.find((command) => command.includes("stat -c '%d|%i|%s'"))
  assert.equal(statCommand, "stat -c '%d|%i|%s' -- '/r/a b.txt'")

  const broken = createSshRemote({ targets: { async exec(_host, command) {
    if (String(command) === 'uname -s') return { code: 0, stdout: 'Linux\n', stderr: '' }
    return { code: 1, stdout: '', stderr: 'stat: not found' }
  } } })
  assert.equal(await broken.identify(HOST, '/r/a.txt'), null, 'an unanswerable platform never produces a guessable identity')
  await remote.dispose()
  await broken.dispose()
})
