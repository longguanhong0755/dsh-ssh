import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import { TransferManager, transferResumeKey } from '../lib/transfer.js'
import { TransferManager as SplitManager } from '../packages/files/transfer.js'
import { createSftpReadStream, supportsPipelinedRead } from '../lib/sftp-io.js'

const host = { id: 'h' }
const opts = { host, hostId: host.id, remoteDir: '/r' }
const data = Buffer.from('abcdefgh')

async function fixture(t, Manager, hooks = {}) {
  const localDir = await mkdtemp(join(tmpdir(), 'transfer-integrity-'))
  t.after(() => rm(localDir, { recursive: true, force: true }))
  const local = join(localDir, 'a')
  const files = new Map()
  const writes = []
  const get = path => {
    if (!files.has(path)) throw Object.assign(new Error('no such file'), { code: 2 })
    return files.get(path)
  }
  const remote = {
    async stat(_, path) { return { size: get(path).length } },
    async exists(_, path) { return files.has(path) },
    async unlink(_, path) { files.delete(path) },
    async openRead(_, path, { start = 0 } = {}) {
      const bytes = get(path).subarray(start)
      const stream = Readable.from([bytes])
      hooks.read?.(files, path, start)
      return { stream, close: () => stream.destroy() }
    },
    async openWrite(_, path, { flags }) {
      writes.push(flags)
      if (flags === 'w') files.set(path, Buffer.alloc(0))
      const stream = new Writable({
        write(chunk, _, cb) { files.set(path, Buffer.concat([get(path), chunk])); cb() },
        final(cb) { hooks.written?.(files, path); cb() }
      })
      return { stream, close: () => stream.destroy() }
    },
    async moveIntoPlace(_, from, to, { noClobber } = {}) {
      hooks.beforeMove?.(files, to)
      if (noClobber && files.has(to)) throw Object.assign(new Error('exists'), { code: 'EEXIST' })
      files.set(to, get(from))
      files.delete(from)
    }
  }
  const core = { files: {
    stat: ({ path }) => remote.stat(host, path),
    openReadStream: ({ path, start }) => remote.openRead(host, path, { start }),
    openWriteStream: ({ path, flags }) => remote.openWrite(host, path, { flags }),
    moveIntoPlace: ({ from, to, noClobber }) => remote.moveIntoPlace(host, from, to, { noClobber }),
    unlink: ({ path }) => remote.unlink(host, path)
  } }
  if (!hooks.oldCore) core.files.moveIntoPlace.noClobber = true
  const manager = new Manager({ core, remote })
  t.after(() => manager.dispose())
  const upload = async (conflict = 'rename', localPaths = [local]) => manager.whenSettled((await manager.enqueueUpload({ ...opts, localPaths, conflict })).id)
  const download = async (conflict = 'rename') => manager.whenSettled((await manager.enqueueDownload({ ...opts, remotePaths: ['/r/a'], localDir, conflict })).id)
  return { manager, files, writes, local, localDir, remote, upload, download }
}

for (const [label, Manager] of [['legacy', TransferManager], ['split', SplitManager]]) {
  test(`${label} upload discards an unrelated prefix despite matching path, size and timestamp`, async t => {
    const f = await fixture(t, Manager)
    await writeFile(f.local, data)
    const key = transferResumeKey(f.local, data.length, (await stat(f.local)).mtimeMs)
    f.files.set(`/r/a.dsh-part-${key}`, Buffer.from('abXd'))
    const result = await f.upload()
    assert.equal(result.state, 'done', JSON.stringify(result.error))
    assert.deepEqual(f.files.get('/r/a'), data)
    assert.deepEqual(f.writes, ['w'])
    assert.equal(result.progress.transferredBytes, data.length)
  })

  test(`${label} download never joins old prefix to a changed same-size source`, async t => {
    const f = await fixture(t, Manager)
    f.files.set('/r/a', data)
    await writeFile(`${f.local}.dsh-part-${transferResumeKey('h|/r/a', data.length)}`, 'abXd')
    const result = await f.download()
    assert.equal(result.state, 'done', JSON.stringify(result.error))
    assert.deepEqual(await readFile(f.local), data)
    assert.equal(result.progress.transferredBytes, data.length)
  })

  for (const bytes of ['short', 'abcdXfgh']) {
    test(`${label} upload checks the whole temporary file before replacing existing content (${bytes})`, async t => {
      const f = await fixture(t, Manager, { written(files, path) { files.set(path, Buffer.from(bytes)) } })
      await writeFile(f.local, data)
      f.files.set('/r/a', Buffer.from('original'))
      const result = await f.upload('overwrite')
      assert.equal(result.state, 'failed')
      assert.equal(result.error.code, 'transfer-verify-failed')
      assert.equal(f.files.get('/r/a').toString(), 'original')
    })
  }

  test(`${label} detects remote same-length changes during download and keeps original target`, async t => {
    const f = await fixture(t, Manager, { read(files, path) { files.set(path, Buffer.from('abcdXfgh')) } })
    f.files.set('/r/a', data)
    await writeFile(f.local, 'original')
    const result = await f.download('overwrite')
    assert.equal(result.state, 'failed')
    assert.equal(await readFile(f.local, 'utf8'), 'original')
  })

  test(`${label} rename protects a target that appears inside the commit`, async t => {
    const f = await fixture(t, Manager, { beforeMove(files, to) { files.set(to, Buffer.from('surprise')) } })
    await writeFile(f.local, data)
    const result = await f.upload()
    assert.equal(result.state, 'failed')
    assert.equal(f.files.get('/r/a').toString(), 'surprise')
  })

  test(`${label} download refuses to overwrite a late competing target`, async t => {
    const f = await fixture(t, Manager)
    f.files.set('/r/a', data)
    const open = f.remote.openRead
    f.remote.openRead = async (...args) => {
      await writeFile(f.local, 'surprise')
      return open(...args)
    }
    const result = await f.download('skip')
    assert.equal(result.state, 'failed')
    assert.equal(await readFile(f.local, 'utf8'), 'surprise')
  })
}

test('an ambiguous batch counts only the target whose contents match the verified part', async t => {
  const f = await fixture(t, TransferManager)
  const other = join(f.localDir, 'b')
  await writeFile(f.local, data)
  await writeFile(other, data)
  f.remote.moveIntoPlaceMany = async (_, pairs) => {
    for (const { from, to } of pairs) {
      f.files.delete(from)
      f.files.set(to, to === '/r/a' ? Buffer.from('abcXefgh') : data)
    }
    return null
  }
  const result = await f.upload('rename', [f.local, other])
  assert.equal(result.state, 'failed')
  assert.equal(result.files.done, 1)
  assert.deepEqual(f.manager.tasks.get(result.id).items.map(item => item.committed), [false, true])
})

// ── 0.7.0 回归：流水线读流不能把「合法短读」或「乱序到达的 0 读」当成整个流结束 ──
//
// SFTP 允许服务器对一次 READ 只返回少于请求长度的字节（短读），这不代表文件结束；
// 只有后续从该位置读到 0 才是结束。并且并发窗口里越界 offset 的 READ 可能先回调 0，
// 而更早 offset 的有效数据还在路上。下面的 fake 通道每次最多只回 5 字节，并让
// 越界 offset 的 0 响应（1ms）故意早于有效数据（8ms）回调，以稳定复现旧实现的
// 「提前 push(null) 丢掉在途数据」。

/** 构造一个会短读、且越界 0 响应先于有效数据回调的自包含 SFTP fake 通道。 */
function makeShortReadChannel(payload, record, options = {}) {
  const maxPerRead = options.maxPerRead ?? 5
  const validDelay = options.validDelay ?? 8
  const eofDelay = options.eofDelay ?? 1
  return {
    open(path, _flags, callback) {
      record.opens += 1
      callback(null, { path })
    },
    close(_handle, callback) {
      record.closes += 1
      callback(null)
    },
    read(_handle, buffer, bufferOffset, length, position, callback) {
      record.reads += 1
      record.inflight += 1
      record.maxInflight = Math.max(record.maxInflight, record.inflight)
      if (position >= payload.length || length <= 0) {
        // 越界 offset：0 响应故意比有效数据更早回调（乱序 EOF）。
        setTimeout(() => {
          record.inflight -= 1
          record.zeroPositions.push(position)
          callback(null, 0)
        }, eofDelay)
        return
      }
      // 合法短读：每次最多只给 maxPerRead 字节，绝不整块返回。
      const bytes = Math.min(maxPerRead, length, payload.length - position)
      setTimeout(() => {
        record.inflight -= 1
        payload.copy(buffer, bufferOffset, position, position + bytes)
        record.served.push({ position, requested: length, bytesRead: bytes })
        callback(null, bytes)
      }, validDelay)
    }
  }
}

/** 等流真正关闭（close 事件）；已经关闭就直接返回。 */
function closed(stream) {
  if (stream.closed) return Promise.resolve()
  return new Promise((resolve, reject) => {
    stream.once('close', resolve)
    stream.once('error', reject)
  })
}

test('0.7.0 stream: legal short reads plus an early out-of-range 0 read still deliver every byte', { timeout: 5000 }, async () => {
  const payload = Buffer.alloc(37)
  for (let index = 0; index < payload.length; index += 1) payload[index] = (index * 7 + 3) % 256
  const record = { opens: 0, closes: 0, reads: 0, inflight: 0, maxInflight: 0, zeroPositions: [], served: [] }
  const channel = makeShortReadChannel(payload, record)
  assert.equal(supportsPipelinedRead(channel), true, 'fake 通道具备 open/read，满足流水线读能力')
  const chunkBytes = 16
  const window = 4
  const stream = createSftpReadStream(channel, '/r/short.bin', { chunkBytes, window })
  assert.ok(stream, '具备 open/read 时返回流水线读流')
  const parts = []
  for await (const part of stream) parts.push(part)
  await closed(stream)
  const out = Buffer.concat(parts)
  // 旧实现：越界 offset 48 的 0 响应先到 → 提前 push(null)，out 为空（或只有第一段 5 字节）。
  assert.deepEqual(out, payload, '短读续读 + 乱序 0 不能提前结束，内容必须逐字节等于源')
  assert.equal(record.inflight, 0, '所有已发 READ 都已 settle')
  assert.equal(record.opens, 1)
  assert.equal(record.closes, 1, '句柄最终关闭一次')
  assert.ok(record.maxInflight <= window, `在途 READ 不超过窗口 ${window}（实测 ${record.maxInflight}）`)
  assert.ok(record.maxInflight > 1, '并发窗口确实大于 1')
  assert.ok(record.zeroPositions.some(position => position >= payload.length), '确实出现过越界 offset 的 0 响应')
  assert.ok(record.served.every(item => item.bytesRead <= 5), '服务器每次最多只返回 5 字节')
  assert.ok(record.served.some(item => item.bytesRead < item.requested), '有效读确实被短读截断，不是整块返回')
})

test('0.7.0 stream: non-zero start with short reads and out-of-order EOF is byte-exact and bounded', { timeout: 5000 }, async () => {
  const payload = Buffer.alloc(120)
  for (let index = 0; index < payload.length; index += 1) payload[index] = (index * 11 + 5) % 256
  const record = { opens: 0, closes: 0, reads: 0, inflight: 0, maxInflight: 0, zeroPositions: [], served: [] }
  const channel = makeShortReadChannel(payload, record)
  const start = 13
  const chunkBytes = 16
  const window = 3
  const stream = createSftpReadStream(channel, '/r/short.bin', { chunkBytes, window, start })
  assert.ok(stream)
  const parts = []
  for await (const part of stream) parts.push(part)
  await closed(stream)
  const out = Buffer.concat(parts)
  assert.deepEqual(out, payload.subarray(start), '从非零 start 起也逐字节正确，EOF 之前的有效数据不能丢')
  assert.equal(record.inflight, 0, '所有已发 READ 都已 settle')
  assert.equal(record.opens, 1)
  assert.equal(record.closes, 1, '句柄最终关闭一次')
  assert.ok(record.maxInflight <= window, `在途 READ 不超过窗口 ${window}（实测 ${record.maxInflight}）`)
  assert.ok(record.maxInflight > 1, '并发窗口确实大于 1')
  assert.ok(record.zeroPositions.length > 0, '确实出现过 0 读（EOF）')
  assert.ok(record.served.every(item => item.position >= start), '不会回头读 start 之前的数据')
  assert.ok(record.served.every(item => item.bytesRead <= 5), '服务器每次最多只返回 5 字节')
  assert.ok(record.served.some(item => item.bytesRead < item.requested), '有效读确实被短读截断')
})
