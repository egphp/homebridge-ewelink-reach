import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_FRIGATE_URL = 'http://127.0.0.1:5040'
const TV_POLL_INTERVAL_MS = 2 * 60 * 1000
const RECONNECT_BASE_MS = 3000
const RECONNECT_MAX_MS = 30000
const TURN_ON_COOLDOWN_MS = 5000
const PERSIST_DEBOUNCE_MS = 1000
const DEFAULT_MANUAL_OFF_COOLDOWN_MS = 60 * 1000
const DEFAULT_AUTO_OFF_SETTLE_MS = 15 * 1000
const EXTEND_LOG_INTERVAL_MS = 60 * 1000

export function readFrigateInternalKey(customKey, devicesJsonPath) {
  if (customKey && typeof customKey === 'string') return customKey.trim()
  const path = devicesJsonPath || join(homedir(), '.frigate-gateway', 'devices.json')
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return typeof parsed?.secret_key === 'string' ? parsed.secret_key.trim() : null
  } catch {
    return null
  }
}

export function probeAirPlayStatusFlags(host, port = 7000, timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!host) return resolve(null)
    const socket = net.createConnection({ host, port })
    const chunks = []
    let done = false
    const finish = (val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { socket.destroy() } catch { /* ignore */ }
      resolve(val)
    }
    const timer = setTimeout(() => finish(null), timeoutMs)
    socket.on('connect', () => {
      socket.write('GET /info RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: AirPlay/320.20\r\n\r\n')
    })
    socket.on('data', (chunk) => {
      chunks.push(chunk)
      const buf = Buffer.concat(chunks)
      const hdrEnd = buf.indexOf('\r\n\r\n')
      if (hdrEnd < 0) return
      const hdr = buf.subarray(0, hdrEnd).toString('utf8')
      const m = hdr.match(/Content-Length:\s*(\d+)/i)
      const expected = m ? Number(m[1]) : 0
      if (expected > 0 && buf.length >= hdrEnd + 4 + expected) {
        const body = buf.subarray(hdrEnd + 4, hdrEnd + 4 + expected)
        // Extract statusFlags directly via built-in macOS plutil (zero npm deps;
        // `-convert json` fails on Apple TV /info binary plists that contain <data> blobs).
        const child = execFile('plutil', ['-extract', 'statusFlags', 'raw', '-o', '-', '-'], { timeout: 1000 }, (err, stdout) => {
          if (err || !stdout) return finish(null)
          const flags = Number(String(stdout).trim())
          finish(Number.isFinite(flags) ? flags : null)
        })
        child.stdin?.end(body)
      }
    })
    socket.on('error', () => finish(null))
    socket.on('close', () => finish(null))
  })
}

export function probePyatvPowerState(host, credentials, binPath = 'atvremote', timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (!host || !credentials) return resolve(null)
    const args = ['-s', host, '--companion-credentials', credentials, 'power_state']
    execFile(binPath, args, { timeout: timeoutMs }, (err, stdout) => {
      if (err || !stdout) return resolve(null)
      const text = String(stdout).trim()
      if (/PowerState\.On/i.test(text)) return resolve(true)
      if (/PowerState\.Off/i.test(text)) return resolve(false)
      resolve(null)
    })
  })
}

export function probeTcpReachable(host, port = 80, timeoutMs = 1000) {
  return new Promise((resolve) => {
    if (!host) return resolve(false)
    const socket = net.createConnection({ host, port })
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket.end() } catch { /* ignore */ }
      try { socket.destroy() } catch { /* ignore */ }
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.on('connect', () => finish(true))
    socket.on('error', () => finish(false))
  })
}

export async function isTvActive(tvGuard = {}, deps = {}) {
  if (!tvGuard || typeof tvGuard !== 'object') return false
  const host = String(tvGuard.host || '').trim()

  // 1) Optional Smart TV screen IP/port probe (e.g. Samsung :8001, LG :3000)
  if (tvGuard.pingHost) {
    const checkTcp = deps.probeTcpReachable || probeTcpReachable
    const up = await checkTcp(tvGuard.pingHost, Number(tvGuard.pingPort) || 8001, 1000)
    if (up) return true
  }

  // 2) Apple TV Companion power_state via pyatv/atvremote (100% accurate for all apps)
  let creds = tvGuard.credentials || null
  if (!creds && tvGuard.credentialsFile) {
    try {
      const parsed = JSON.parse(readFileSync(tvGuard.credentialsFile, 'utf8'))
      creds = parsed?.companion || parsed?.credentials || null
    } catch { /* ignore */ }
  }
  if (host && creds) {
    const checkPyatv = deps.probePyatvPowerState || probePyatvPowerState
    const powerOn = await checkPyatv(host, creds, tvGuard.atvremoteBin || 'atvremote')
    if (typeof powerOn === 'boolean') return powerOn
  }

  // 3) Zero-pairing fallback: Apple TV AirPlay RTSP /info statusFlags active session bit (0x800)
  if (host) {
    const checkAirPlay = deps.probeAirPlayStatusFlags || probeAirPlayStatusFlags
    const flags = await checkAirPlay(host, Number(tvGuard.port) || 7000)
    if (Number.isFinite(flags) && (flags & 0x800) !== 0) return true
  }

  return false
}

// Lights react to detected OBJECTS (Frigate labels, `person` by default), never to raw pixel motion:
// `<camera>/motion` fires on light changes / noise and kept the lights on all day.
const DEFAULT_TRIGGER_OBJECTS = ['person']

function normalizeObjects(value) {
  const list = Array.isArray(value) ? value : []
  const labels = [...new Set(list.map((v) => String(v ?? '').trim().toLowerCase()).filter(Boolean))]
  return labels.length > 0 ? labels : [...DEFAULT_TRIGGER_OBJECTS]
}

export class FrigateMotionController {
  constructor(options = {}) {
    this.rules = Array.isArray(options.rules)
      ? options.rules
        .filter((r) => r?.camera && Array.isArray(r.devices) && r.devices.length > 0)
        .map((r) => ({ ...r, objects: normalizeObjects(r.objects) }))
      : []
    this.frigateUrl = String(options.frigateUrl || DEFAULT_FRIGATE_URL).replace(/\/+$/, '')
    this.internalKey = readFrigateInternalKey(options.internalKey, options.devicesJsonPath)
    this.log = options.log || (() => {})
    this.onTrigger = options.onTrigger || (async () => {})
    this.onExpire = options.onExpire || (async () => {})
    this.isRuleOn = typeof options.isRuleOn === 'function' ? options.isRuleOn : null
    this.checkTv = options.checkTv || isTvActive
    this.now = options.now || (() => Date.now())
    this.manualOffCooldownMs = options.manualOffCooldownMs
    this.autoOffSettleMs = options.autoOffSettleMs
    // Deadlines survive a Homebridge restart: loadDeadlines() -> { camera: epochMs },
    // saveDeadlines(map, meta) must be durable (atomic write). Both optional (tests, no storage).
    this.saveDeadlines = typeof options.saveDeadlines === 'function' ? options.saveDeadlines : null
    this.persisted = {}
    try {
      const loaded = typeof options.loadDeadlines === 'function' ? options.loadDeadlines() : null
      if (loaded && typeof loaded === 'object') this.persisted = { ...loaded }
    } catch { /* unreadable deadlines = none */ }
    this.persistedKeys = new Set(Object.keys(this.persisted))
    this.persistTimer = null
    this.persistDirty = false

    this.stopped = false
    this.socket = null
    this.reconnectTimer = null
    this.reconnectAttempt = 0
    this.tvPollTimer = null

    // Per-rule runtime state keyed by camera name
    this.state = new Map()
    for (const rule of this.rules) {
      this.state.set(String(rule.camera), {
        rule,
        motionActive: false,
        // Latest tracked-object count per label: motionActive is "any label > 0", so one label
        // dropping to 0 never clears motion while another label is still present.
        objectCounts: new Map(),
        lastMotionAt: 0,
        lastExtendLogAt: 0,
        motionSeq: 0,
        lastTurnOnAt: 0,
        deadlineMs: 0,
        notBeforeMs: 0,
        suppressUntilMs: 0,
        suppressReason: null,
        expiring: false,
        timer: null,
        tvActive: false,
      })
    }
  }

  timeoutMsFor(rule) {
    return Math.max(Number(rule.timeoutMinutes) || 60, 0.001) * 60 * 1000
  }

  manualOffCooldownMsFor(rule) {
    if (rule?.manualOffCooldownSeconds !== undefined && rule?.manualOffCooldownSeconds !== null && rule?.manualOffCooldownSeconds !== '') {
      const sec = Number(rule.manualOffCooldownSeconds)
      if (Number.isFinite(sec) && sec >= 0) return sec * 1000
    }
    if (this.manualOffCooldownMs !== undefined && this.manualOffCooldownMs !== null) {
      const ms = Number(this.manualOffCooldownMs)
      if (Number.isFinite(ms) && ms >= 0) return ms
    }
    return DEFAULT_MANUAL_OFF_COOLDOWN_MS
  }

  autoOffSettleMsFor(rule) {
    if (rule?.autoOffSettleSeconds !== undefined && rule?.autoOffSettleSeconds !== null && rule?.autoOffSettleSeconds !== '') {
      const sec = Number(rule.autoOffSettleSeconds)
      if (Number.isFinite(sec) && sec >= 0) return sec * 1000
    }
    if (this.autoOffSettleMs !== undefined && this.autoOffSettleMs !== null) {
      const ms = Number(this.autoOffSettleMs)
      if (Number.isFinite(ms) && ms >= 0) return ms
    }
    return DEFAULT_AUTO_OFF_SETTLE_MS
  }

  // Blocks Frigate re-triggering right after a user manually turns a target light OFF
  // (e.g. from Apple Home, wall switch, or eWeLink app), absorbing delayed RTSP exit frames
  // (~5s) and the camera's light-off -> IR cut-filter flash on static furniture.
  noteManualOff(matchesRule, reason = 'manual_off') {
    if (this.stopped || typeof matchesRule !== 'function') return
    const now = this.now()
    let changed = false
    for (const [camera, entry] of this.state.entries()) {
      if (!matchesRule(entry.rule)) continue
      const cooldownMs = this.manualOffCooldownMsFor(entry.rule)
      if (cooldownMs <= 0) continue
      const wasSuppressed = entry.suppressUntilMs > now && entry.suppressReason === reason
      entry.suppressUntilMs = Math.max(entry.suppressUntilMs, now + cooldownMs)
      entry.suppressReason = reason
      if (!wasSuppressed) {
        this.log(`Frigate motion (${camera}): manual OFF — pausing motion turn-on for ${Math.round(cooldownMs / 1000)}s`)
      }
      changed = true
    }
    if (changed) this.persistDeadlines({ force: true })
  }

  // Clears any active manual-off or post-auto-off suppression immediately when a user
  // explicitly turns a target switch back ON.
  noteManualOn(matchesRule) {
    if (this.stopped || typeof matchesRule !== 'function') return
    let changed = false
    for (const entry of this.state.values()) {
      if (!matchesRule(entry.rule)) continue
      if (entry.suppressUntilMs || entry.suppressReason) {
        entry.suppressUntilMs = 0
        entry.suppressReason = null
        changed = true
      }
    }
    if (changed) this.persistDeadlines({ force: true })
  }

  // Writes { camera: deadlineMs } for every armed camera. A change in WHICH cameras are armed
  // (a first arm or a clear) is written at once; a sliding extension of an already armed
  // deadline is debounced, so a burst of motion events does not rewrite the file each time.
  persistDeadlines({ force = false } = {}) {
    if (!this.saveDeadlines) return
    const keys = new Set()
    for (const [camera, entry] of this.state.entries()) if (entry.deadlineMs) keys.add(camera)
    const keysChanged = keys.size !== this.persistedKeys.size || [...keys].some((k) => !this.persistedKeys.has(k))
    this.persistDirty = true
    if (force || keysChanged) {
      this.flushPersist()
      return
    }
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.flushPersist()
    }, PERSIST_DEBOUNCE_MS)
    this.persistTimer.unref?.()
  }

  flushPersist() {
    clearTimeout(this.persistTimer)
    this.persistTimer = null
    if (!this.saveDeadlines || !this.persistDirty) return
    this.persistDirty = false
    const now = this.now()
    const map = {}
    const meta = {}
    for (const [camera, entry] of this.state.entries()) {
      if (entry.deadlineMs) map[camera] = entry.deadlineMs
      const info = {}
      if (entry.lastMotionAt > 0) info.lastMotionAt = entry.lastMotionAt
      if (entry.suppressUntilMs > now) {
        info.suppressUntilMs = entry.suppressUntilMs
        if (entry.suppressReason) info.suppressReason = entry.suppressReason
      }
      if (Object.keys(info).length > 0) meta[camera] = info
    }
    try {
      this.saveDeadlines(map, meta)
      this.persistedKeys = new Set(Object.keys(map))
    } catch (error) {
      this.persistDirty = true
      this.log(`Frigate motion deadlines not saved: ${error?.message || error}`)
    }
  }

  // Aligns the armed deadlines with the real light state. `isOn(rule)` returns true when any
  // target of the rule is ON, false when all are OFF, undefined when the rule is not affected
  // (so a sibling channel / another rule is never touched). Called at startup with every rule
  // and from the platform's state-change hook for every source (Apple Home, wall switch, app).
  //  - ON and nothing armed: arm the persisted deadline (restart) or a full timeout.
  //  - OFF and armed: clear the deadline, nothing is left to turn off.
  reconcile(isOn, { notBeforeMs = 0 } = {}) {
    if (this.stopped) return
    let changed = false
    for (const [camera, entry] of this.state.entries()) {
      if (entry.expiring) continue
      const on = isOn(entry.rule)
      if (on === undefined) continue
      if (on) {
        if (entry.deadlineMs) continue
        const now = this.now()
        const timeoutMs = this.timeoutMsFor(entry.rule)
        const saved = Number(this.persisted[camera])
        delete this.persisted[camera]
        // A saved deadline beyond now+timeout can only come from a clock that moved back.
        entry.deadlineMs = Number.isFinite(saved) && saved > 0 ? Math.min(saved, now + timeoutMs) : now + timeoutMs
        entry.notBeforeMs = notBeforeMs
        entry.lastExtendLogAt = now
        this.armTimer(camera)
        this.log(`Frigate motion (${camera}): ${entry.rule.devices.join(', ')} is ON without an armed timer — auto-off in ${Math.max(Math.round((entry.deadlineMs - now) / 60000), 0)}m`)
        changed = true
      } else {
        delete this.persisted[camera]
        if (!entry.deadlineMs) continue
        clearTimeout(entry.timer)
        entry.timer = null
        entry.deadlineMs = 0
        changed = true
      }
    }
    if (changed) this.persistDeadlines()
  }

  start() {
    if (this.stopped || this.rules.length === 0) return
    this.connectWs()
    if (this.rules.some((r) => r.tvGuard)) {
      this.tvPollTimer = setInterval(() => {
        void this.pollTvGuards().catch(() => {})
      }, TV_POLL_INTERVAL_MS)
      this.tvPollTimer.unref?.()
    }
    this.log(`Frigate motion automation active for ${this.rules.map((r) => `${r.camera} (${r.objects.join('/')}, ${r.timeoutMinutes || 60}m)`).join(', ')}`)
  }

  connectWs() {
    if (this.stopped) return
    clearTimeout(this.reconnectTimer)
    let url
    try {
      url = new URL(this.frigateUrl)
    } catch {
      this.log(`Frigate motion invalid URL: ${this.frigateUrl}`)
      return
    }
    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
    }
    if (this.internalKey) {
      headers['x-frigate-internal-key'] = this.internalKey
    }
    const req = http.request({
      host: url.hostname,
      port: Number(url.port) || 80,
      path: '/ws',
      headers,
    })
    req.on('upgrade', (_res, socket, head) => {
      if (this.stopped) {
        socket.destroy()
        return
      }
      this.socket = socket
      this.reconnectAttempt = 0
      this.log('Frigate real-time motion WebSocket connected')
      let buf = Buffer.alloc(0)
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f
          const masked = (buf[1] & 0x80) !== 0
          let len = buf[1] & 0x7f
          let offset = 2
          if (len === 126) {
            if (buf.length < 4) break
            len = buf.readUInt16BE(2)
            offset = 4
          } else if (len === 127) {
            if (buf.length < 10) break
            len = Number(buf.readBigUInt64BE(2))
            offset = 10
          }
          const maskLen = masked ? 4 : 0
          if (buf.length < offset + maskLen + len) break
          let payload = buf.subarray(offset + maskLen, offset + maskLen + len)
          if (masked) {
            const mask = buf.subarray(offset, offset + 4)
            const unmasked = Buffer.allocUnsafe(len)
            for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ mask[i & 3]
            payload = unmasked
          }
          buf = buf.subarray(offset + maskLen + len)

          if (opcode === 0x09) {
            // Ping -> send masked Pong
            this.sendPong(socket, payload)
          } else if (opcode === 0x08) {
            socket.destroy()
            return
          } else if (opcode === 0x01) {
            try {
              this.handleWsMessage(JSON.parse(payload.toString('utf8')))
            } catch { /* ignore malformed frame */ }
          }
        }
      }
      socket.on('data', onData)
      // Bytes that arrived in the same chunk as the 101 response are handed over as `head`:
      // a first frame sent right behind the handshake must not be lost.
      if (head && head.length > 0) onData(head)
      socket.on('close', () => {
        if (this.socket === socket) {
          this.socket = null
          // The "motion OFF" that would have cleared these never arrives on a dead socket:
          // a stale motionActive=true would extend the light's timer forever.
          for (const entry of this.state.values()) {
            entry.motionActive = false
            entry.objectCounts.clear()
          }
        }
        this.scheduleReconnect()
      })
      socket.on('error', () => {
        try { socket.destroy() } catch { /* ignore */ }
      })
    })
    req.on('response', (res) => {
      this.log(`Frigate WebSocket rejected (HTTP ${res.statusCode}); retrying`)
      res.resume()
      this.scheduleReconnect()
    })
    req.on('error', () => {
      this.scheduleReconnect()
    })
    req.end()
  }

  sendPong(socket, payload) {
    try {
      const len = Math.min(payload.length, 125)
      const mask = randomBytes(4)
      const frame = Buffer.alloc(6 + len)
      frame[0] = 0x8a
      frame[1] = 0x80 | len
      mask.copy(frame, 2)
      for (let i = 0; i < len; i += 1) frame[6 + i] = payload[i] ^ mask[i & 3]
      socket.write(frame)
    } catch { /* ignore */ }
  }

  scheduleReconnect() {
    if (this.stopped) return
    clearTimeout(this.reconnectTimer)
    this.reconnectAttempt += 1
    const wait = Math.min(RECONNECT_BASE_MS * this.reconnectAttempt, RECONNECT_MAX_MS)
    this.reconnectTimer = setTimeout(() => this.connectWs(), wait)
    this.reconnectTimer.unref?.()
  }

  handleWsMessage(msg) {
    if (!msg || typeof msg !== 'object' || !msg.topic) return
    const topic = String(msg.topic)

    // 1) Per-object ACTIVE count topic: "<camera>/<label>/active" => integer count of
    //    currently non-stationary tracked objects. It only HOLDS presence
    //    (entry.motionActive keeps a running auto-off timer from expiring) and never turns
    //    lights on or resets the timer: when Frigate loses and re-creates the track of a
    //    static object (e.g. the reception chair seen as `person` after an IR flicker), the
    //    new track starts with motionless_count 0 and is reported active for the first
    //    detect.stationary.threshold frames (~10 s) before it becomes stationary, so this
    //    count goes to 1 with nobody there. Turn-on comes only from `events` (section 2).
    //    "<camera>/<label>" (total count) includes stationary objects and is ignored, as are
    //    "<camera>/motion", "<camera>/<label>/snapshot", and "<zone>/<label>/active" (first
    //    segment must be a watched camera).
    if (topic !== 'events' && topic !== 'reviews') {
      const parts = topic.split('/')
      if (parts.length !== 3 || parts[2] !== 'active') return
      const [cam, rawLabel] = parts
      const label = rawLabel.toLowerCase()
      const entry = this.state.get(cam)
      if (!entry || label === 'motion' || !entry.rule.objects.includes(label)) return
      const payload = String(msg.payload ?? '').trim()
      if (!/^\d+$/.test(payload)) return
      entry.objectCounts.set(label, Number(payload))
      entry.motionActive = [...entry.objectCounts.values()].some((n) => n > 0)
      return
    }

    // `reviews` are built from the same tracked objects but carry no movement information,
    // so a re-created static track would open a review too: they never turn lights on.
    if (topic === 'reviews') return

    // 2) Frigate `events` (new/update) for watched cameras: the ONLY turn-on / timer-reset
    //    source. Requires a matching label that is not a false positive, not stationary,
    //    not inactive, AND has really moved: Frigate's tracker starts `position_changes` at 0
    //    and bumps it the first time the box moves away from where the object appeared (and
    //    again whenever a stationary object starts moving), publishing an `update` at that
    //    moment. A person walking in reaches position_changes >= 1 within the first frames;
    //    a chair re-detected in place stays at 0 forever. Periodic (60s) stationary updates
    //    (`stationary: true`, `active: false`) are dropped so a stuck object never extends
    //    the timer.
    let data = msg.payload
    if (typeof data === 'string') {
      try { data = JSON.parse(data) } catch { return }
    }
    if (!data || typeof data !== 'object') return
    if (data.type !== 'new' && data.type !== 'update') return
    const after = data.after && typeof data.after === 'object' ? data.after : null
    if (!after) return
    const cam = after.camera || data.before?.camera
    const entry = cam ? this.state.get(cam) : null
    if (!entry) return
    if (after.false_positive === true) return
    if (after.stationary === true || after.active === false) return
    if (!(Number(after.position_changes) >= 1)) return
    const label = String(after.label ?? data.before?.label ?? '').trim().toLowerCase()
    if (entry.rule.objects.includes(label)) this.onMotionDetected(cam, topic)
  }

  onMotionDetected(camera, reason = 'motion') {
    const entry = this.state.get(camera)
    if (!entry || this.stopped) return
    const now = this.now()
    if (entry.suppressUntilMs > now) return
    if (entry.suppressUntilMs || entry.suppressReason) {
      entry.suppressUntilMs = 0
      entry.suppressReason = null
    }
    const timeoutMs = this.timeoutMsFor(entry.rule)
    const wasArmed = entry.deadlineMs > 0
    entry.lastMotionAt = now
    entry.motionSeq += 1
    entry.deadlineMs = now + timeoutMs
    this.armTimer(camera)
    this.persistDeadlines()

    if (!wasArmed) {
      entry.lastExtendLogAt = now
    } else if (now - entry.lastExtendLogAt >= EXTEND_LOG_INTERVAL_MS) {
      entry.lastExtendLogAt = now
      this.log(`Frigate motion (${camera}): motion detected — timer reset to ${Math.max(Math.round(timeoutMs / 60000), 1)}m for ${entry.rule.devices.join(', ')}`)
    }

    // Instant turn-on with short debounce so continuous motion extends timer without spamming LAN
    if (now - entry.lastTurnOnAt >= TURN_ON_COOLDOWN_MS) {
      entry.lastTurnOnAt = now
      void Promise.resolve(this.onTrigger(entry.rule, { camera, reason, deadlineMs: entry.deadlineMs })).catch(() => {})
    }
  }

  armTimer(camera) {
    const entry = this.state.get(camera)
    if (!entry) return
    clearTimeout(entry.timer)
    if (this.stopped || !entry.deadlineMs) return
    const now = this.now()
    // notBeforeMs: after a restart an overdue deadline waits for LAN + cloud to come up.
    const waitMs = Math.max(entry.deadlineMs - now, entry.notBeforeMs - now, 50)
    entry.timer = setTimeout(() => {
      void this.handleTimerExpired(camera).catch(() => {})
    }, waitMs)
    entry.timer.unref?.()
  }

  async handleTimerExpired(camera) {
    const entry = this.state.get(camera)
    if (!entry || this.stopped) return
    const now = this.now()
    const timeoutMs = Math.max(Number(entry.rule.timeoutMinutes) || 60, 0.001) * 60 * 1000

    // Still active motion -> extend full window
    if (entry.motionActive) {
      entry.deadlineMs = now + timeoutMs
      this.armTimer(camera)
      this.persistDeadlines()
      return
    }

    // TV presence guard -> if TV is ON, treat as motion and extend!
    if (entry.rule.tvGuard) {
      const motionSeqAtCheck = entry.motionSeq
      const tvOn = await this.checkTv(entry.rule.tvGuard).catch(() => false)
      // Motion that arrived during the TV check already re-armed the timer through
      // onMotionDetected(); turning the lights off (or touching the timer) now would undo it.
      if (this.stopped || entry.motionSeq !== motionSeqAtCheck) return
      entry.tvActive = Boolean(tvOn)
      if (tvOn) {
        entry.deadlineMs = now + timeoutMs
        this.armTimer(camera)
        this.persistDeadlines()
        this.log(`Frigate motion (${camera}): TV is ON — extending ${entry.rule.devices.join(', ')} by ${entry.rule.timeoutMinutes}m`)
        return
      }
    }

    const settleMs = this.autoOffSettleMsFor(entry.rule)
    entry.deadlineMs = 0
    clearTimeout(entry.timer) // pollTvGuards may have re-armed one during the TV check
    entry.timer = null
    if (settleMs > 0) {
      entry.suppressUntilMs = Math.max(entry.suppressUntilMs, this.now() + settleMs)
      entry.suppressReason = 'auto_off_settle'
    }
    entry.expiring = true
    this.persistDeadlines()
    try {
      await Promise.resolve(this.onExpire(entry.rule, { camera })).catch(() => {})
    } finally {
      entry.expiring = false
      if (!this.stopped) {
        if (this.isRuleOn && this.isRuleOn(entry.rule)) {
          // A target switch failed to turn off: clear optical settle and retry in <= 60s
          // instead of leaving the switch stuck ON without a deadline.
          entry.suppressUntilMs = 0
          entry.suppressReason = null
          const retryMs = Math.min(timeoutMs, 60_000)
          entry.deadlineMs = this.now() + retryMs
          this.armTimer(camera)
          this.persistDeadlines()
        } else if (settleMs > 0) {
          entry.suppressUntilMs = Math.max(entry.suppressUntilMs, this.now() + settleMs)
          entry.suppressReason = 'auto_off_settle'
        }
      }
    }
  }

  async pollTvGuards() {
    if (this.stopped) return
    const now = this.now()
    for (const [camera, entry] of this.state.entries()) {
      if (!entry.rule.tvGuard || !entry.deadlineMs) continue
      const tvOn = await this.checkTv(entry.rule.tvGuard).catch(() => false)
      if (this.stopped || !entry.deadlineMs) continue
      entry.tvActive = Boolean(tvOn)
      if (tvOn) {
        const timeoutMs = this.timeoutMsFor(entry.rule)
        entry.deadlineMs = now + timeoutMs
        this.armTimer(camera)
        this.persistDeadlines()
      }
    }
  }

  getStatus() {
    const now = this.now()
    const out = []
    for (const [camera, entry] of this.state.entries()) {
      out.push({
        camera,
        devices: entry.rule.devices,
        timeoutMinutes: entry.rule.timeoutMinutes || 60,
        motionActive: entry.motionActive,
        tvActive: entry.tvActive,
        lastMotionAt: entry.lastMotionAt || null,
        deadlineMs: entry.deadlineMs || null,
        suppressUntilMs: entry.suppressUntilMs > now ? entry.suppressUntilMs : null,
        suppressReason: entry.suppressUntilMs > now ? entry.suppressReason : null,
      })
    }
    return out
  }

  stop() {
    this.stopped = true
    this.flushPersist()
    clearTimeout(this.reconnectTimer)
    clearInterval(this.tvPollTimer)
    for (const entry of this.state.values()) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    try { this.socket?.destroy() } catch { /* ignore */ }
    this.socket = null
  }
}
