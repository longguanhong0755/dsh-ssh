// SessionBridge methods: stdout tailing, live preview chunks and the polling fallback.
//
// Moved verbatim out of lib/bridge.js (the bodies still use `this`) and assigned
// onto SessionBridge.prototype at the end of that module.

import { randomUUID } from 'node:crypto'
import { errorText, firstLine, nowIso, q } from '../util.js'
import { MAX_BRIDGE_LINE_BYTES, STREAM_RETRY_MS, STREAM_WATCHDOG_MS, runnerFailureMessage } from './shared.js'
import { prepareShadow, shadowConsume, shadowReset } from './shadow.js'
import {
  DEFAULT_HEARTBEAT_MS,
  floorSeq,
  isGeneration,
  resolveProtocolMode,
  SeqWatermark
} from './protocol.js'
import { FOLLOW_STATUS, FollowChannel, rangeLineCommand } from './follow.js'
import { LegacyLineAdapter } from './legacy-adapter.js'

export const streamMethods = {
  /**
   * `stability.bridgeProtocol`: v2 follows the generation log line by line with
   * the host adapter; v1 is the old byte tail; shadow keeps v1 and reports side
   * band differences. Read per start so a settings change applies to the next
   * attach without rebuilding the bridge.
   */
  protocolMode(state) {
    return resolveProtocolMode(this.store?.settings)
  },

  /** True while a v2 reader owns the session (including gap reads and backoff). */
  followActive(state) {
    return Boolean(state?.followHandle || state?.followChannel?.active)
  },

  /** v2 is only safe once the runtime knows its generation log and base seq. */
  followEligible(state) {
    const sdk = state?.sdk
    return Boolean(sdk && isGeneration(sdk.generation) && sdk.outFile)
  },

  warnFollowFallback(state, reason) {
    const key = `${reason}:${state.sdk?.generation || 0}`
    if (state.followWarned === key) return
    state.followWarned = key
    this.log('warn', `bridge: follow v2 unavailable for ${state.localSessionId} (${reason}); using v1 tail`)
  },

  /**
   * Start exactly one reader for a session. v2 is the default, but every path
   * that cannot prove a generation log falls back to the old byte tail instead
   * of failing the turn; shadow keeps the legacy tail plus its diagnosis.
   */
  async startTail(state) {
    if (state.followHandle) return state.followHandle
    // A gap read temporarily has no exec handle but keeps the same channel and
    // watermark; starting a second channel here would duplicate the resume.
    if (state.followChannel?.active) return state.followChannel
    if (!state.running && !state.sdk) return
    const mode = this.protocolMode(state)
    const wanted = mode === 'v2' && !state.followFallback && this.followEligible(state)
    if (state.stream) {
      // A legacy tail may have been opened before the runtime generation was
      // restored (journal reattach). v2 takes over only when the legacy reader
      // has not consumed bytes yet; switching a reading v1 stream would replay
      // its byte offset as v2 seqs and duplicate projected events.
      if (!wanted || Number(state.offset) > 0) return state.stream
      this.stopTail(state)
    }
    if (mode === 'v2' && !state.followFallback && !this.followEligible(state)) {
      this.warnFollowFallback(state, 'no sdk generation/out file')
    }
    if (!wanted) return await this.startLegacyTail(state)
    try {
      const handle = await this.startFollow(state)
      if (handle || state.followHandle) return handle
      if (state.closed || this.disposed || !state.sdk) return null
    } catch (error) {
      state.followFallback = true
      this.log('warn', `bridge: follow v2 start failed for ${state.localSessionId}: ${errorText(error)}; falling back to v1`)
      this.stopTail(state)
    }
    return await this.startLegacyTail(state)
  },

  /**
   * v2 single reader. The host adapter wraps each physical v1 log line into an
   * envelope; only the original payload reaches consumeFrame, so the projection
   * layer does not learn the wire format. A journaled follow cursor restores the
   * line/adapter position across local restarts.
   */
  async startFollow(state) {
    if (state.followHandle) return state.followHandle
    if (!this.followEligible(state)) return null
    const sdk = state.sdk
    const generation = Number(sdk.generation)
    const baseSeq = floorSeq(sdk.baseSeq)
    let lastSeq = baseSeq
    const cursor = state.followCursor
    if (cursor && Number(cursor.generation) === generation && Number.isSafeInteger(Number(cursor.lastSeq))) {
      lastSeq = Math.max(lastSeq, floorSeq(cursor.lastSeq))
    }
    const sessionId = state.remoteSessionId || state.localSessionId
    const channel = new FollowChannel({
      sessionId,
      lineMode: true,
      lineAdapter: new LegacyLineAdapter({ sessionId, generation, baseSeq }),
      watermark: new SeqWatermark({ seq: lastSeq }),
      baseBackoffMs: Math.max(1, Number(state.followBaseBackoffMs) || 500),
      maxBackoffMs: Math.max(1000, Number(state.followMaxBackoffMs) || 30000)
    })
    channel.open({ generation, baseSeq })
    state.followChannel = channel
    state.followStderr = ''
    this.rememberFollowCursor(state)
    this.startFollowHeartbeat(state)
    const handle = await this.openFollowStream(state, channel)
    if (!handle) {
      this.stopFollowHeartbeat(state)
      // Do not leave an active channel without an exec: startTail would treat
      // it as a live reader and never fall back.
      if (state.followChannel === channel) {
        channel.close('start failed')
        state.followChannel = null
      }
      return null
    }
    state.followEvents = 0
    state.followStartFailures = 0
    this.log('info', `bridge: follow v2 for ${state.localSessionId} generation ${generation} from seq ${channel.fromSeq}`)
    return handle
  },

  /** One long-lived exec, with the adapter re-anchored to the command's line. */
  async openFollowStream(state, channel) {
    const sdk = state.sdk
    if (!sdk?.outFile) return null
    const epoch = state.generation
    this.reanchorFollow(channel)
    const command = channel.commandFor(sdk.outFile)
    // stdout already buffered on a handle that was closed by a reconnect, a
    // gap read or a rotation must never enter the channel: the adapter has
    // been re-anchored for the next reader, so those bytes would be relabelled
    // with fresh seq numbers and projected twice.
    const token = { stale: false }
    let handle
    try {
      handle = await this.pool.execStream(state.host, command, {
        onStdout: (chunk) => {
          if (token.stale) return
          if (state.followChannel === channel && !state.closed && !this.disposed) {
            this.consumeFollow(state, chunk)
          }
        },
        onStderr: (chunk) => {
          if (token.stale) return
          const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
          state.followStderr = `${state.followStderr || ''}${text}`.slice(-4000)
        }
      })
    } catch (error) {
      token.stale = true
      throw error
    }
    if (state.closed || this.disposed || state.sdk !== sdk || state.generation !== epoch || state.followChannel !== channel) {
      // This attach lost a race (boot/stop/new generation). Close it, and keep
      // its done() from surfacing as an unhandled rejection.
      token.stale = true
      handle.done?.catch?.(() => {})
      try {
        handle.close()
      } catch {
        // ignore
      }
      return null
    }
    handle.followToken = token
    state.followHandle = handle
    state.followDone = handle.done
      .then((result) => this.onFollowClosed(state, result, handle, channel))
      .catch((error) => this.onFollowError(state, error, handle, channel))
    state.streamClosed = false
    this.markTransport(state, 'connected')
    return handle
  },

  /**
   * Reset the adapter to the physical line the next command will print. `tail
   * -n +N` restarts exactly at `fromLine`, so the adapter's lineNo must be N-1;
   * this also discards a partial line from the closed reader.
   */
  reanchorFollow(channel, fromLine = channel.fromLine) {
    if (!channel) return
    channel.lineBuffer = Buffer.alloc(0)
    const line = Math.max(1, Number(fromLine) || 1)
    channel.lineAdapter?.reset({
      generation: channel.generation,
      baseSeq: channel.baseSeq,
      lineNo: line - 1
    })
  },

  /** Feed one stdout chunk; project payloads, never control frames. */
  consumeFollow(state, chunk) {
    const channel = state.followChannel
    if (!channel || !chunk) return
    const result = channel.feed(chunk)
    for (const envelope of result.events || []) {
      const payload = envelope?.payload
      if (payload && typeof payload === 'object') this.consumeFrame(state, payload)
    }
    if (result.events?.length) {
      // Bytes from the follow are the only proof the command works; a stream
      // that exits before this stays a startup failure for fallback purposes.
      state.followEvents = (Number(state.followEvents) || 0) + result.events.length
      state.followStartFailures = 0
    }
    this.markTransport(state, 'connected')
    if (result.gap) this.queueFollowGap(state)
    if (result.rotation) this.queueFollowRotation(state, result.rotation)
    if (result.control?.length && channel.status === FOLLOW_STATUS.ended) {
      this.log('info', `bridge: follow v2 for ${state.localSessionId} reached a terminal control frame`)
      this.closeFollowHandle(state)
      this.stopFollowHeartbeat(state)
    }
    this.rememberFollowCursor(state)
    if (state.running || state.turnOpen) this.rememberActive(state)
    this.saveSoon()
  },

  /**
   * A gap cannot be range-read while the follow exec is attached (spec R.4).
   * Close the reader, run one `sed` range read into the same watermark, then
   * reopen `tail -n` at the next missing line. The rejected follow bytes are
   * recovered by replay, never skipped with resyncFrom.
   */
  queueFollowGap(state) {
    const channel = state.followChannel
    if (!channel || !channel.watermark.waitingFor()) return null
    if (state.followGapTask) return state.followGapTask
    const task = this.drainFollowGaps(state)
      .catch((error) => {
        this.log('warn', `bridge: follow gap read failed for ${state.localSessionId}: ${errorText(error)}`)
      })
      .finally(() => {
        // A stopTail/new generation may have replaced the task meanwhile; only
        // the owner clears its own slot.
        if (state.followGapTask === task) state.followGapTask = null
      })
    state.followGapTask = task
    return task
  },

  async drainFollowGaps(state) {
    const channel = state.followChannel
    if (!channel) return
    let attempts = 0
    while (state.followChannel === channel && !state.closed && !this.disposed) {
      const gap = channel.watermark.waitingFor()
      if (!gap) break
      if (attempts >= 2) {
        this.log('warn', `bridge: follow gap did not heal for ${state.localSessionId} (${gap.from}-${gap.to}); replaying follow`)
        break
      }
      attempts += 1
      const sdk = state.sdk
      if (!sdk?.outFile) break
      const fromLine = Math.max(1, gap.from - channel.baseSeq)
      const toLine = Math.max(fromLine, gap.to - channel.baseSeq)
      this.closeFollowHandle(state)
      // The range read prints physical lines from the gap start; anchor the
      // adapter there or every replayed line would get a seq past the hole.
      channel.lineBuffer = Buffer.alloc(0)
      channel.lineAdapter?.reset({
        generation: channel.generation,
        baseSeq: channel.baseSeq,
        lineNo: fromLine - 1
      })
      let result
      try {
        result = await this.pool.exec(
          state.host,
          rangeLineCommand({ file: sdk.outFile, fromLine, toLine }),
          { timeoutMs: 15000 }
        )
      } catch (error) {
        this.log('warn', `bridge: follow range read failed for ${state.localSessionId}: ${errorText(error)}`)
        break
      }
      state.followRangeReads = (Number(state.followRangeReads) || 0) + 1
      const bytes = Buffer.isBuffer(result?.stdout)
        ? result.stdout
        : Buffer.from(String(result?.stdout || ''), 'utf8')
      if (bytes.length) this.consumeFollow(state, bytes)
    }
    if (state.followChannel !== channel || state.closed || this.disposed) return
    this.reanchorFollow(channel)
    try {
      await this.openFollowStream(state, channel)
    } catch (error) {
      this.log('warn', `bridge: follow reopen after gap failed for ${state.localSessionId}: ${errorText(error)}`)
      this.handleFollowTransportLoss(state, channel, true)
    }
    this.rememberFollowCursor(state)
    if (state.running || state.turnOpen) this.rememberActive(state)
    this.saveSoon()
  },

  queueFollowRotation(state, rotation) {
    const channel = state.followChannel
    if (!channel) return null
    if (state.followRotationTask) return state.followRotationTask
    const task = this.applyFollowRotation(state, channel, rotation)
      .catch((error) => {
        this.log('warn', `bridge: follow rotation failed for ${state.localSessionId}: ${errorText(error)}`)
      })
      .finally(() => {
        if (state.followRotationTask === task) state.followRotationTask = null
      })
    state.followRotationTask = task
    return task
  },

  /** A remote generation roll: adopt the new meta, re-anchor and reopen. */
  async applyFollowRotation(state, channel, rotation) {
    if (state.followChannel !== channel) return
    this.closeFollowHandle(state)
    const meta = await this.readSdkMeta(state)
    if (!meta) {
      this.log('warn', `bridge: follow rotation had no meta for ${state.localSessionId}; reopening current log`)
    } else {
      try {
        channel.rotate(meta)
        state.followEvents = 0
        state.followStartFailures = 0
        if (state.sdk) {
          state.sdk.generation = channel.generation
          state.sdk.baseSeq = channel.baseSeq
          Object.assign(state.sdk, this.sdkPaths(state, channel.generation))
        }
        state.eventsFile = state.sdk?.outFile || state.eventsFile
        this.log('info', `bridge: follow v2 rotated ${state.localSessionId} to generation ${channel.generation}`)
      } catch (error) {
        this.log('warn', `bridge: follow rotation rejected for ${state.localSessionId}: ${errorText(error)}`)
      }
    }
    this.reanchorFollow(channel)
    try {
      await this.openFollowStream(state, channel)
    } catch (error) {
      this.log('warn', `bridge: follow reopen after rotation failed for ${state.localSessionId}: ${errorText(error)}`)
      this.handleFollowTransportLoss(state, channel, true)
    }
    this.rememberFollowCursor(state)
    if (state.running || state.turnOpen) this.rememberActive(state)
    this.saveSoon()
  },

  rememberFollowCursor(state) {
    const channel = state.followChannel
    if (!channel) return state.followCursor || null
    state.followCursor = {
      generation: channel.generation,
      baseSeq: channel.baseSeq,
      lastSeq: channel.lastSeq
    }
    return state.followCursor
  },

  startFollowHeartbeat(state) {
    this.stopFollowHeartbeat(state)
    if (!state.followChannel) return
    state.followTimer = setInterval(() => this.followTick(state), DEFAULT_HEARTBEAT_MS)
    if (typeof state.followTimer.unref === 'function') state.followTimer.unref()
  },

  stopFollowHeartbeat(state) {
    if (!state.followTimer) return
    clearInterval(state.followTimer)
    state.followTimer = null
  },

  /**
   * Liveness is checked before synthesizing so a stalled event loop (more than
   * 15s between ticks) is still detected. A synthetic beat only keeps an idle
   * but healthy stream alive; transport loss itself is reported by done/error,
   * and never fails the turn.
   */
  followTick(state, now = Date.now()) {
    const channel = state.followChannel
    if (!channel || !state.followHandle || state.closed || this.disposed) return
    const liveness = channel.checkLiveness(now)
    // FollowChannel reports the transition as the literal 'disconnected'; it is
    // not one of the persistent FOLLOW_STATUS values.
    if (liveness === 'disconnected') {
      this.log('warn', `bridge: follow v2 heartbeat went stale for ${state.localSessionId}; reconnecting`)
      this.handleFollowTransportLoss(state, channel)
      return
    }
    const beat = channel.synthesizeHeartbeat(now)
    if (!beat) return
    state.followHeartbeats = (Number(state.followHeartbeats) || 0) + 1
    this.rememberFollowCursor(state)
    if (state.running || state.turnOpen) this.rememberActive(state)
    this.saveSoon()
  },

  scheduleFollowReconnect(state, delayMs = 0) {
    if (state.followRetryTimer) {
      clearTimeout(state.followRetryTimer)
      state.followRetryTimer = null
    }
    if (state.closed || this.disposed || !state.sdk || !state.followChannel) return
    const delay = Math.max(0, Number(delayMs) || 0)
    state.followRetryTimer = setTimeout(() => {
      state.followRetryTimer = null
      void this.reopenFollow(state)
    }, delay)
    if (typeof state.followRetryTimer.unref === 'function') state.followRetryTimer.unref()
  },

  async reopenFollow(state) {
    const channel = state.followChannel
    if (!channel || state.followHandle || state.closed || this.disposed || !state.sdk) return
    if (channel.status === FOLLOW_STATUS.ended || channel.status === FOLLOW_STATUS.closed) return
    try {
      const handle = await this.openFollowStream(state, channel)
      if (!handle) return
      channel.onReconnect(Date.now())
      this.startFollowHeartbeat(state)
      this.rememberFollowCursor(state)
      if (state.running || state.turnOpen) this.rememberActive(state)
      this.saveSoon()
      this.log('info', `bridge: follow v2 reconnected ${state.localSessionId} at seq ${channel.fromSeq}`)
    } catch (error) {
      this.log('warn', `bridge: follow v2 reconnect failed for ${state.localSessionId}: ${errorText(error)}`)
      this.handleFollowTransportLoss(state, channel, true)
    }
  },

  /** Close the exec but keep the channel/watermark so replay can resume. */
  closeFollowHandle(state) {
    const handle = state.followHandle
    if (!handle) return null
    state.followHandle = null
    state.followDone = null
    if (handle.followToken) handle.followToken.stale = true
    try {
      handle.close()
    } catch {
      // ignore
    }
    return handle
  },

  /**
   * One transport loss: mark the channel reconnecting (exponential backoff),
   * close the reader and arm exactly one retry timer. Never failTurn.
   */
  handleFollowTransportLoss(state, channel = state.followChannel, forceBackoff = false) {
    if (!channel || state.closed || this.disposed) return
    if (channel.status === FOLLOW_STATUS.ended || channel.status === FOLLOW_STATUS.closed) {
      this.markTransport(state, 'disconnected', 'follow ended')
      this.closeFollowHandle(state)
      this.stopFollowHeartbeat(state)
      return
    }
    this.markTransport(state, 'reconnecting', 'follow transport lost')
    let delayMs
    if (!forceBackoff && channel.status === FOLLOW_STATUS.reconnecting) {
      delayMs = Math.max(0, Number(channel.nextRetryAt) - Date.now())
    } else {
      // A failed reopen is a fresh loss: advance the attempt so a broken host
      // cannot spin at the already-elapsed retry time.
      delayMs = channel.onDisconnect(Date.now()).delayMs
    }
    this.closeFollowHandle(state)
    this.scheduleFollowReconnect(state, delayMs)
  },

  /**
   * A follow command that never produced a frame and kept exiting is a startup
   * failure, not a transient transport loss (`tail -f` on a missing generation
   * exits immediately). Retrying forever would leave the turn waiting, so after
   * a bounded number of tries fall back to the v1 byte tail, which waits for
   * the file itself. A stream that has produced at least one event keeps the
   * reconnect path instead.
   */
  async fallbackFollowStartup(state, channel) {
    if (state.followFallback || !state.sdk || state.followChannel !== channel) return false
    if ((Number(state.followEvents) || 0) > 0) return false
    state.followStartFailures = (Number(state.followStartFailures) || 0) + 1
    if (state.followStartFailures < 3) return false
    state.followFallback = true
    this.log('warn', `bridge: follow v2 never started for ${state.localSessionId}; falling back to v1`)
    this.stopTail(state)
    try {
      await this.startLegacyTail(state)
    } catch (error) {
      this.log('warn', `bridge: v1 fallback after follow startup failure failed for ${state.localSessionId}: ${errorText(error)}`)
    }
    return true
  },

  async onFollowClosed(state, result, handle, channel) {
    if (state.followHandle !== handle || state.followChannel !== channel) return
    state.followHandle = null
    state.followDone = null
    if (handle?.followToken) handle.followToken.stale = true
    if (!state.running && state.sdk) {
      // An idle resident runtime may have been reaped; do not reconnect a
      // reader to a generation whose runner is gone. The next prompt boots a
      // fresh generation (and clears the old cursor in bootSdk).
      const alive = await this.processAlive(state)
      if (!alive && state.followChannel === channel && !state.running) {
        channel.close('runtime exited')
        state.followChannel = null
        state.sdk = null
        this.stopFollowHeartbeat(state)
        this.log('info', `bridge: follow v2 stopped for ${state.localSessionId}; sdk runtime exited while idle`)
        return
      }
    }
    const code = Number(result?.code)
    if (code && code !== 0) {
      const detail = String(state.followStderr || result?.stderr || '').trim().slice(0, 300)
      this.log('warn', `bridge: follow v2 for ${state.localSessionId} exited ${code}${detail ? `: ${detail}` : ''}`)
    }
    if (await this.fallbackFollowStartup(state, channel)) return
    this.handleFollowTransportLoss(state, channel)
  },

  async onFollowError(state, error, handle, channel) {
    if (state.followHandle !== handle || state.followChannel !== channel) return
    state.followHandle = null
    state.followDone = null
    if (handle?.followToken) handle.followToken.stale = true
    this.log('warn', `bridge: follow v2 for ${state.localSessionId} failed: ${errorText(error)}`)
    if (await this.fallbackFollowStartup(state, channel)) return
    this.handleFollowTransportLoss(state, channel)
  },

  /**
   * Stop both transports for one session. Idempotent and safe from detach,
   * cancel, host disconnect and killSdk; the follow cursor is deliberately kept
   * so the next attach resumes rather than replaying from the generation base.
   */
  stopTail(state) {
    this.stopFollowHeartbeat(state)
    if (state.followRetryTimer) {
      clearTimeout(state.followRetryTimer)
      state.followRetryTimer = null
    }
    this.closeFollowHandle(state)
    if (state.followChannel) {
      state.followChannel.close('tail stopped')
      state.followChannel = null
    }
    state.followDone = null
    state.followGapTask = null
    state.followRotationTask = null
    const hadStream = Boolean(state.stream)
    try {
      state.stream?.close()
    } catch {
      // ignore
    }
    state.stream = null
    state.streamDone = null
    if (hadStream) state.streamClosed = true
    return hadStream
  },

  buildTailCommand(state) {
    const start = Math.max(0, Number(state.offset) || 0) + 1
    const tailPidFile = `${state.eventsFile}.tail.pid`
    return [
      `pid=$(cat ${q(state.pidFile)} 2>/dev/null || echo 0)`,
      'if [ -z "$pid" ] || [ "$pid" = "0" ]; then exit 3; fi',
      // A local app restart drops the SSH channel but the remote tail keeps
      // reading until the runner exits. Retire the previous watcher first so
      // one session never accumulates tail processes across restarts.
      `old=$(cat ${q(tailPidFile)} 2>/dev/null || echo 0)`,
      `if [ "$old" != "0" ] && [ -r "/proc/$old/cmdline" ] && grep -qF ${q(state.eventsFile)} "/proc/$old/cmdline" 2>/dev/null; then kill "$old" 2>/dev/null || true; fi`,
      'n=0',
      `while [ ! -f ${q(state.eventsFile)} ] && [ "$n" -lt 250 ] && kill -0 "$pid" 2>/dev/null; do sleep 0.02; n=$((n+1)); done`,
      // A relaunched runner recreates out.jsonl, so a byte offset saved from
      // the previous one points past its end; `tail -c +N` would then print
      // "file truncated" and skip the new turn. Read from the start instead
      // and tell the bridge to drop the stale offset.
      `size=$(stat -c %s ${q(state.eventsFile)} 2>/dev/null || echo 0)`,
      `if [ "$size" -lt ${start - 1} ]; then start=1; printf '%s\\n' '{"__bridge":"tail-reset"}'; else start=${start}; fi`,
      'if command -v stdbuf >/dev/null 2>&1; then',
      `  stdbuf -oL tail -c +$start -f ${q(state.eventsFile)} & tp=$!`,
      'else',
      `  tail -c +$start -f ${q(state.eventsFile)} & tp=$!`,
      'fi',
      `echo "$tp" > ${q(tailPidFile)} 2>/dev/null || true`,
      'while kill -0 "$pid" 2>/dev/null; do sleep 0.1; done',
      'sleep 0.2',
      'kill "$tp" 2>/dev/null || true',
      'wait "$tp" 2>/dev/null || true',
      `rm -f ${q(tailPidFile)} 2>/dev/null || true`,
      'exit 0'
    ].join('\n')
  },

  /**
   * v1: one long-lived SSH channel follows the detached runner's JSONL file by
   * byte offset. The runner itself stays detached, so closing the local app only
   * drops this channel; the next attach resumes from the saved byte offset.
   * Shadow mode keeps this transport and feeds its adapter side band.
   */
  async startLegacyTail(state) {
    if (state.stream || state.followHandle || state.followChannel?.active) return
    if (!state.running && !state.sdk) return
    // The shadow sidecar shares this tail (one SSH reader only). It is created
    // before exec so the first chunk already has a line cursor.
    try {
      await prepareShadow(state, this)
    } catch (error) {
      this.log('warn', `bridge shadow setup skipped for ${state.localSessionId}: ${errorText(error)}`)
    }
    const generation = state.generation
    const resident = Boolean(state.sdk)
    const ownerSdk = state.sdk || null
    const handle = await this.pool.execStream(state.host, this.buildTailCommand(state), {
      onStdout: (chunk) => {
        if (resident || state.generation === generation) this.consumeBytes(state, chunk)
      },
      onStderr: (chunk) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        state.tailStderr = `${state.tailStderr || ''}${text}`.slice(-4000)
      }
    })
    if ((!state.running && !state.sdk) || (!resident && state.generation !== generation)) {
      try {
        handle.close()
      } catch {
        // ignore
      }
      return
    }
    state.stream = handle
    state.streamClosed = false
    state.streamDone = handle.done
      .then((result) => this.onStreamClosed(state, result, generation, resident, ownerSdk))
      .catch((error) => this.onStreamError(state, error, generation, resident))
  },

  consumeBytes(state, chunk) {
    if (state.followChannel?.active) return
    if (!chunk || chunk.length === 0) return
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    state.offset += buffer.length
    state.byteBuffer = state.byteBuffer.length === 0 ? buffer : Buffer.concat([state.byteBuffer, buffer])
    if (state.byteBuffer.length > MAX_BRIDGE_LINE_BYTES) {
      // Dropping the partial line silently loses events, which then surfaces
      // as an unexplained hang. A line this large is a transport failure, so
      // say so and fail the turn instead of mirroring a truncated transcript.
      const bytes = state.byteBuffer.length
      state.byteBuffer = Buffer.alloc(0)
      const message = `远端事件行超过 ${MAX_BRIDGE_LINE_BYTES} 字节（${bytes}），桥接无法完整读取本回合；请减小单条消息或调高 DSH_SSH_MAX_LINE_BYTES`
      this.log('error', `bridge line buffer overflow for ${state.localSessionId}: ${message}`)
      if (state.running) this.failTurn(state, message)
      return
    }
    let index = state.byteBuffer.indexOf(10)
    while (index >= 0) {
      const rawLine = state.byteBuffer.subarray(0, index).toString('utf8')
      const line = rawLine.trim()
      state.byteBuffer = state.byteBuffer.subarray(index + 1)
      if (line) {
        let event
        try {
          event = JSON.parse(line)
        } catch {
          event = null
        }
        if (event?.__bridge === 'tail-reset') {
          shadowReset(state, 'tail-reset', (error) => this.log('warn', `bridge shadow reset failed for ${state.localSessionId}: ${errorText(error)}`))
        } else {
          // Sidecar only: the v1 projection below is still the only writer.
          shadowConsume(state, rawLine, event, (error) => this.log('warn', `bridge shadow feed failed for ${state.localSessionId}: ${errorText(error)}`))
        }
        if (event) this.consumeFrame(state, event)
      } else {
        // v1 ignores blank lines, but they are still physical lines: the shadow
        // cursor must advance or every later seq would shift by one.
        shadowConsume(state, rawLine, null, (error) => this.log('warn', `bridge shadow feed failed for ${state.localSessionId}: ${errorText(error)}`))
      }
      index = state.byteBuffer.indexOf(10)
    }
    // Persist the offset whenever mirrored bytes belong to an open turn, even
    // if the bridge has not adopted it as running yet: replaying those bytes
    // on the next attach would duplicate steps the anchor already published.
    if (state.running || state.turnOpen) this.rememberActive(state)
    this.saveSoon()
  },

  async readStderrTail(state) {
    try {
      const tail = await this.pool.exec(
        state.host,
        `tail -30 ${q(state.stderrFile)} 2>/dev/null || true`,
        { timeoutMs: 10000 }
      )
      return String(tail.stdout || '').trim()
    } catch {
      return ''
    }
  },

  async processAlive(state) {
    try {
      const alive = await this.pool.exec(
        state.host,
        `if [ -f ${q(state.pidFile)} ]; then p=$(cat ${q(state.pidFile)}); kill -0 $p 2>/dev/null && echo alive || echo dead; else echo dead; fi`,
        { timeoutMs: 10000 }
      )
      return String(alive.stdout || '').trim() === 'alive'
    } catch {
      return true
    }
  },

  async onStreamClosed(state, result, generation, resident = false, ownerSdk = null) {
    // The legacy callback must never tear down a v2 reader. Follow loss has its
    // own handler (onFollowClosed), which reconnects without failing the turn.
    if (this.followActive(state)) return
    if (!resident && state.generation !== generation) return
    state.stream = null
    state.streamClosed = true
    if (!state.running) {
      // An idle resident runtime may have been reaped by its TTL watchdog.
      // Drop the stale handle so the next prompt boots a fresh one instead of
      // writing into a dead FIFO.
      if (resident && ownerSdk && state.sdk === ownerSdk) {
        const alive = await this.processAlive(state)
        if (!alive && state.sdk === ownerSdk) {
          state.sdk = null
          this.log('info', `bridge: sdk runtime exited for ${state.localSessionId}; next turn will resume`)
        }
      }
      return
    }
    // Drain bytes written between tail's last read and the process exit.
    try {
      const drain = await this.pool.execStream(
        state.host,
        `tail -c +${Math.max(0, Number(state.offset) || 0) + 1} ${q(state.eventsFile)} 2>/dev/null || true`,
        {
          onStdout: (chunk) => {
            if (resident || state.generation === generation) this.consumeBytes(state, chunk)
          }
        }
      )
      await drain.done
    } catch {
      // best effort
    }
    if ((!resident && state.generation !== generation) || !state.running) return
    if (state.final) {
      this.finish(state)
      return
    }
    this.markTransport(state, 'disconnected', 'stream closed')
    const alive = await this.processAlive(state)
    if ((!resident && state.generation !== generation) || !state.running) return
    if (alive) {
      // tail disappeared but the runner is still alive (missing tail, channel
      // reset): fall back to the polling transport.
      this.log('warn', `bridge stream closed early for ${state.localSessionId}; falling back to polling`)
      this.switchToPoll(state)
      return
    }
    // `tail -f` reports "file truncated" when the runner replaced out.jsonl,
    // then exits; the turn itself can still be running. Re-attach from byte 0
    // instead of declaring the runtime dead. Bounded so a broken file cannot
    // spin here.
    if (/file truncated/iu.test(state.tailStderr || '') && (state.tailResets || 0) < 2) {
      state.tailResets = (state.tailResets || 0) + 1
      state.offset = 0
      state.byteBuffer = Buffer.alloc(0)
      state.tailStderr = ''
      shadowReset(state, 'file-truncated', (error) => this.log('warn', `bridge shadow reset failed for ${state.localSessionId}: ${errorText(error)}`))
      this.log('warn', `bridge: remote event log was recreated for ${state.localSessionId}; re-attaching the tail from the start`)
      await this.startTail(state)
      if (state.stream || state.followHandle) return
    }
    const detail = (await this.readStderrTail(state)) || state.tailStderr || ''
    if ((!resident && state.generation !== generation) || !state.running) return
    if (state.cancelled) {
      this.finish(state)
      return
    }
    if (!resident && await this.retryWithoutStream(state, detail)) return
    if (resident && ownerSdk && state.sdk === ownerSdk) state.sdk = null
    const fallback = resident
      ? 'the remote dsh SDK runtime exited before finishing this turn'
      : 'the remote dsh runner exited before finishing this turn'
    this.failTurn(state, runnerFailureMessage(detail, fallback))
    this.log('warn', `bridge: remote turn ended without final for ${state.localSessionId}${detail ? `: ${detail.slice(0, 300)}` : ''}`)
  },

  onStreamError(state, error, generation, resident = false) {
    if (this.followActive(state)) return
    if (!resident && state.generation !== generation) return
    state.stream = null
    state.streamClosed = true
    if (!state.running) return
    this.log('warn', `bridge stream failed for ${state.localSessionId}: ${errorText(error)}`)
    this.markTransport(state, 'reconnecting', firstLine(errorText(error)))
    this.switchToPoll(state)
  },

  /**
   * The remote profile's stream plugin is a convenience projection. If it
   * cannot load, rewrite the profile without it and relaunch the same turn
   * once so the feature degrades instead of killing the session.
   */
  async retryWithoutStream(state, detail) {
    if (state.retriedStream) return false
    if (!/dsh-ssh-stream|ERR_MODULE_NOT_FOUND|Cannot find package|failed to resolve/iu.test(String(detail))) return false
    state.retriedStream = true
    // Cooldown, not a permanent kill switch: another turn (after the retry
    // window) probes the stream plugin again and recovers automatically.
    this.streamRetryAt.set(state.workspace.id, Date.now() + STREAM_RETRY_MS)
    for (const key of [...this.profiles.keys()]) {
      if (key.startsWith(`${state.workspace.id}:`)) this.profiles.delete(key)
    }
    this.log('warn', `bridge: remote stream plugin failed to load for ${state.workspace.name}; retrying in ${Math.round(STREAM_RETRY_MS / 1000)}s`)
    try {
      await this.ensureProfile(state)
    } catch (error) {
      this.log('warn', `bridge: plain profile rewrite failed: ${errorText(error)}`)
      return false
    }
    if (!state.lastEnvelope) return false
    state.running = false
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = null
    }
    this.stopTail(state)
    // Retry path: the caller returns synchronously, so a rejected startTurn
    // would be unhandled here and exit the whole DSH process.
    void this.startTurn(state, state.lastEnvelope, { retry: true }).catch((error) => {
      this.log('warn', `bridge: retry turn failed to start for ${state.localSessionId}: ${errorText(error)}`)
    })
    return true
  },

  switchToPoll(state) {
    if (this.followActive(state)) return
    if (state.byteBuffer.length > 0) {
      state.buffer += state.byteBuffer.toString('utf8')
      state.byteBuffer = Buffer.alloc(0)
    }
    this.schedulePoll(state)
  },

  schedulePoll(state) {
    if (state.timer || !state.running) return
    // A broken transport backs off instead of hammering a flapping host; any
    // successful probe resets deadPolls and the next delay returns to pollMs.
    const failures = Math.max(0, Number(state.deadPolls) || 0)
    const delay = failures > 0
      ? Math.min(this.pollMs * (2 ** Math.min(failures - 1, 5)), 30000)
      : this.pollMs
    state.timer = setTimeout(() => {
      state.timer = null
      // `poll` only catches faults inside its own try; the `schedulePoll` at the
      // end runs outside it, so the detached call still needs a handler.
      void this.poll(state).catch((error) => {
        this.log('warn', `bridge poll failed for ${state.localSessionId}: ${errorText(error)}`)
      })
    }, delay)
    if (typeof state.timer.unref === 'function') state.timer.unref()
  },

  async poll(state) {
    if (!state.running || state.polling || this.followActive(state)) return
    state.polling = true
    try {
      // One exec for both the file size and the runner's liveness: a polling
      // turn already pays one SSH round trip per interval, so halving the
      // probes halves the latency/noise on the target.
      const probe = await this.pool.exec(
        state.host,
        [
          `if [ -f ${q(state.eventsFile)} ]; then s=$(wc -c < ${q(state.eventsFile)}); else s=0; fi`,
          `if [ -f ${q(state.pidFile)} ]; then p=$(cat ${q(state.pidFile)} 2>/dev/null); kill -0 "$p" 2>/dev/null && a=alive || a=dead; else a=dead; fi`,
          'printf "@@SIZE %s\\n@@ALIVE %s\\n" "$s" "$a"'
        ].join('\n'),
        { timeoutMs: 15000 }
      )
      const probeOut = String(probe.stdout || '')
      const size = Number((probeOut.match(/@@SIZE\s+(\d+)/u) || [])[1]) || 0
      const alive = (probeOut.match(/@@ALIVE\s+(\w+)/u) || [])[1] || 'alive'
      // Reaching the host proves the transport is healthy. `alive === 'dead'`
      // below is separate evidence about the runner, not about this channel.
      this.markTransport(state, 'connected')
      if (size < state.offset) {
        // The runner was relaunched and recreated out.jsonl: the saved offset
        // points past the new file, so waiting for it to grow would hang the
        // turn forever. Re-read from the start, exactly like the tail does.
        this.log('warn', `bridge: remote event log was recreated for ${state.localSessionId}; polling from the start`)
        state.offset = 0
        state.byteBuffer = Buffer.alloc(0)
        state.buffer = ''
      }
      if (size > state.offset) {
        const chunkResult = await this.pool.exec(
          state.host,
          `tail -c +${state.offset + 1} ${q(state.eventsFile)}`,
          { timeoutMs: 25000 }
        )
        const chunk = chunkResult.stdout || ''
        if (chunk) {
          state.offset += Buffer.byteLength(chunk, 'utf8')
          state.buffer += chunk
          this.consume(state)
          if (state.running) this.rememberActive(state)
          this.saveSoon()
        }
      }
      if (!state.final && !state.running) {
        // finished by cancel
      } else if (!state.final && state.running) {
        if (alive === 'dead' && !state.final) {
          state.deadPolls = (state.deadPolls || 0) + 1
          if (state.deadPolls >= 2) {
            const tail = await this.pool.exec(
              state.host,
              `tail -20 ${q(state.stderrFile)} 2>/dev/null || true`,
              { timeoutMs: 10000 }
            ).catch(() => ({ stdout: '' }))
            const detail = String(tail.stdout || '').trim()
            if (!state.cancelled) {
              const fallback = state.sdk
                ? 'the remote dsh SDK runtime exited before finishing this turn'
                : 'the remote dsh runner exited before finishing this turn'
              this.failTurn(state, runnerFailureMessage(detail, fallback))
            } else {
              this.finish(state)
            }
            this.log('warn', `bridge: remote turn ended without final for ${state.localSessionId}${detail ? `: ${detail.slice(0, 300)}` : ''}`)
          }
        } else {
          state.deadPolls = 0
        }
      }
    } catch (error) {
      this.log('warn', `bridge poll failed for ${state.localSessionId}: ${errorText(error)}`)
      state.deadPolls = (state.deadPolls || 0) + 1
      // Transport failure is not runner death. Keep the turn open and retry;
      // only an explicit `@@ALIVE dead` (or a remote exit) may fail it.
      this.markTransport(
        state,
        state.deadPolls >= 3 ? 'disconnected' : 'reconnecting',
        firstLine(errorText(error))
      )
    } finally {
      state.polling = false
    }
    if (state.running) this.schedulePoll(state)
  },

  consume(state) {
    const lines = state.buffer.split('\n')
    state.buffer = lines.pop() || ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let event
      try {
        event = JSON.parse(trimmed)
      } catch {
        continue
      }
      // Same dispatcher as the tail: the SDK runtime writes JSON-RPC
      // `session.event` notifications, which only consumeFrame can unwrap.
      // Dispatching these lines with consumeEvent dropped every durable
      // record during a polling turn (assistant message, step/end, turn/end),
      // so the turn hung forever while the live preview kept streaming.
      this.consumeFrame(state, event)
    }
  },

  append(state, type, data, options) {
    try {
      return state.agent.session.append(type, data, options)
    } catch (error) {
      this.log('warn', `bridge: append ${type} failed for ${state.localSessionId}: ${errorText(error)}`)
      return null
    }
  },

  emitStream(state, frame) {
    const agent = state.agent
    try {
      if (agent?.dispatch && typeof agent.dispatch.emit === 'function') {
        agent.dispatch.emit('agent/assistant-stream', { frame })
        state.streamEmitted = (state.streamEmitted || 0) + 1
        return true
      }
      if (agent?.ctx && typeof agent.ctx.emit === 'function') {
        agent.ctx.emit('agent/assistant-stream', { agent, frame })
        state.streamEmitted = (state.streamEmitted || 0) + 1
        return true
      }
      if (this.ctx && typeof this.ctx.emit === 'function') {
        this.ctx.emit('agent/assistant-stream', { agent, frame })
        state.streamEmitted = (state.streamEmitted || 0) + 1
        return true
      }
    } catch (error) {
      if (!state.streamEmitWarned) {
        state.streamEmitWarned = true
        this.log('warn', `bridge: assistant-stream emit failed for ${state.localSessionId}: ${errorText(error)}`)
      }
      return false
    }
    if (!state.streamEmitWarned) {
      state.streamEmitWarned = true
      this.log('warn', `bridge: no assistant-stream emitter for ${state.localSessionId}; live preview disabled`)
    }
    return false
  },

  /**
   * Record transport evidence separately from runner/turn state. A lost channel
   * is `reconnecting`/`disconnected`; it must never be rendered as a dead
   * remote runner. The UI reads this field only when it carries evidence.
   */
  markTransport(state, stage, detail = '') {
    const next = String(stage || '')
    const previous = state.transportStage || ''
    if (previous === next && !detail) return
    state.transportStage = next
    state.transportChangedAt = Date.now()
    if (detail) state.transportDetail = String(detail).slice(0, 300)
    if (previous && previous !== next) {
      this.log('info', `bridge: transport ${previous} -> ${next} for ${state.localSessionId}`)
    }
  },

  /**
   * Mirror the bridge's turn state onto the local Agent status.
   *
   * Intercepting followup() bypasses the stock agent loop, so its phase never
   * leaves idle: the native UI would render a remote turn as finished (no live
   * turn, no stop button) even though the runner is still working. The session
   * controller forwards `agent/status` to the client as api-session/status,
   * which is what drives the running state and the stop control.
   */
  emitAgentStatus(state, status) {
    const agent = state.agent
    const payload = { agent, status }
    try {
      if (agent?.dispatch && typeof agent.dispatch.emit === 'function') {
        agent.dispatch.emit('agent/status', { status })
        return
      }
      if (agent?.ctx && typeof agent.ctx.emit === 'function') {
        agent.ctx.emit('agent/status', payload)
        return
      }
      if (this.ctx && typeof this.ctx.emit === 'function') this.ctx.emit('agent/status', payload)
    } catch (error) {
      this.log('warn', `bridge: agent status emit failed for ${state.localSessionId}: ${errorText(error)}`)
    }
  },

  /**
   * Allocate the next assistant-stream revision for this agent.
   *
   * The renderer's follow connection enforces a single strictly increasing
   * revision sequence per agent (it drops the whole carrier with
   * `skipped revision N` otherwise) and resumes from the accumulator's last
   * revision. AssistantStreamAttempt advances the agent's own counter once per
   * frame; bridged frames are forged locally, so they must advance the very
   * same counter instead of restarting at 1 for every attempt.
   */
  nextStreamRevision(state) {
    const agent = state.agent
    const current = Number(agent?.assistantStreamRevision)
    const previous = Number.isFinite(current) && current >= 0 ? current : (Number(state.streamRevision) || 0)
    const next = previous + 1
    state.streamRevision = next
    if (agent && typeof agent === 'object') {
      try {
        agent.assistantStreamRevision = next
      } catch {
        // A frozen agent still gets the bridge-local counter, which is
        // continuous across attempts; only a mixed real/forged stream breaks.
      }
    }
    return next
  },

  ensureLive(state, remoteAttemptId = '') {
    if (state.liveAttempt) {
      const current = state.liveAttempt.remoteId || ''
      const incoming = remoteAttemptId ? String(remoteAttemptId) : ''
      if (!incoming || !current || incoming === current) return state.liveAttempt
      // A provider retry starts a new attempt for the same step. Retire the
      // failed preview before opening the next one.
      this.settleLive(state, null)
    }
    this.ensureStep(state)
    const attempt = { id: randomUUID(), remoteId: remoteAttemptId ? String(remoteAttemptId) : '', revision: 0, index: 0 }
    state.liveAttempt = attempt
    const revision = this.nextStreamRevision(state)
    attempt.revision = revision
    this.emitStream(state, {
      type: 'start',
      attemptId: attempt.id,
      revision,
      turn: state.remoteTurn || state.turn,
      step: state.remoteStep || 1
    })
    return attempt
  },

  pushLive(state, chunk, time, remoteAttemptId = '') {
    if (!chunk || typeof chunk !== 'object' || typeof chunk.type !== 'string') return
    const attempt = this.ensureLive(state, remoteAttemptId)
    // Buffer the streamed text too: if the turn is cancelled or fails before
    // the durable message arrives, the preview is rebuilt from these blocks
    // instead of being abandoned with the temporary row.
    const blockType = chunk.type === 'reasoning-delta' ? 'reasoning' : chunk.type === 'text-delta' ? 'text' : ''
    if (blockType) this.appendContentBlock(state.liveBlocks || (state.liveBlocks = []), blockType, chunk.text)
    const at = Number.isFinite(Number(time)) ? Number(time) : Date.now()
    const revision = this.nextStreamRevision(state)
    attempt.revision = revision
    const types = state.streamChunkTypes || (state.streamChunkTypes = {})
    types[chunk.type] = (types[chunk.type] || 0) + 1
    this.emitStream(state, {
      type: 'chunk',
      attemptId: attempt.id,
      revision,
      index: attempt.index,
      time: at,
      chunk
    })
    attempt.index += 1
  },

  /** Close the live attempt, pointing a committed end at the durable message. */
  settleLive(state, event) {
    const attempt = state.liveAttempt
    if (!attempt) return
    state.liveAttempt = null
    const seq = Number(event?.seq)
    if (event?.type === 'assistant/message' && Number.isSafeInteger(seq)) {
      const revision = this.nextStreamRevision(state)
      this.emitStream(state, {
        type: 'end',
        attemptId: attempt.id,
        revision,
        index: attempt.index,
        outcome: { kind: 'committed', eventType: 'assistant/message', seq }
      })
      return
    }
    const revision = this.nextStreamRevision(state)
    this.emitStream(state, {
      type: 'end',
      attemptId: attempt.id,
      revision,
      index: attempt.index,
      outcome: { kind: 'abandoned' }
    })
  },

  consumeStreamEvent(state, frame) {
    // Resumed turns replay the JSONL file; their transient frames are stale
    // once the local session already holds the durable events.
    if (!state.live || state.cancelled || !state.running || !frame) return
    const stats = state.streamStats || (state.streamStats = { frames: 0, chunks: 0, firstAt: 0, lastAt: 0 })
    stats.frames += 1
    stats.lastAt = Date.now()
    if (frame.type === 'start') {
      this.ensureLive(state, frame.attemptId)
      return
    }
    if (frame.type === 'chunk') {
      stats.chunks += 1
      if (!stats.firstAt) stats.firstAt = stats.lastAt
      this.pushLive(state, frame.chunk, frame.time, frame.attemptId)
    }
  },

  clearStreamWatchdog(state) {
    if (!state.streamWatchdog) return
    clearTimeout(state.streamWatchdog)
    state.streamWatchdog = null
  },

  /**
   * If the runtime accepted a prompt but never produced a transient frame, the
   * answer will only appear at step end. Record it loudly instead of leaving a
   * silent non-streaming session; the durable path still completes the turn.
   */
  armStreamWatchdog(state) {
    this.clearStreamWatchdog(state)
    if (!state.streamExpected) return
    state.streamWatchdog = setTimeout(() => {
      state.streamWatchdog = null
      if (!state.running) return
      if ((state.streamStats?.frames || 0) > 0) return
      this.log('warn', `bridge: no assistant-stream frames for ${state.localSessionId} after ${STREAM_WATCHDOG_MS}ms (transport=${state.sdk ? 'sdk' : 'headless'})`)
    }, STREAM_WATCHDOG_MS)
    if (typeof state.streamWatchdog.unref === 'function') state.streamWatchdog.unref()
  },

  noteStreamStats(state) {
    const stats = state.streamStats || {}
    const elapsed = state.turnStartedAt ? Date.now() - state.turnStartedAt : 0
    const seen = this.streamSeen.get(state.localSessionId) || {}
    this.traceStream({
      at: nowIso(),
      session: state.localSessionId,
      transport: state.sdk ? 'sdk' : 'headless',
      emitted: state.streamEmitted || 0,
      seenFrames: seen.frames || 0,
      seenChunks: seen.chunks || 0,
      lastRevision: seen.revision || 0,
      agentRevision: Number(state.agent?.assistantStreamRevision) || 0,
      probe: Boolean(this.streamProbe),
      frames: stats.frames || 0,
      chunks: stats.chunks || 0,
      types: state.streamChunkTypes || {},
      elapsed
    })
    if ((stats.frames || 0) > 0) {
      const first = stats.firstAt && state.turnStartedAt ? stats.firstAt - state.turnStartedAt : 0
      this.log('info', `bridge stream: ${state.localSessionId} frames=${stats.frames} chunks=${stats.chunks} first=${first}ms turn=${elapsed}ms`)
    } else if (state.streamExpected) {
      this.log('warn', `bridge: turn for ${state.localSessionId} produced no stream frames (transport=${state.sdk ? 'sdk' : 'headless'}, ${elapsed}ms)`)
    }
  }
}
