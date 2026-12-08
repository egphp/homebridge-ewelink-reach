import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const HISTORY_WINDOW_MS = 48 * 60 * 60 * 1000
export const MAX_HISTORY_ENTRIES = 5000

let writeSeq = 0

export function defaultHistoryPath(storagePath) {
  const base = storagePath || join(homedir(), '.homebridge')
  return join(base, 'ewelink-reach', 'history.json')
}

export function normalizeIp(raw) {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('::ffff:')) return trimmed.slice(7)
  return trimmed
}

export function loadHapPairedPermissions(storagePath, bridgeUsername) {
  const base = storagePath || join(homedir(), '.homebridge')
  const clean = String(bridgeUsername || '').replace(/[^A-Fa-f0-9]/g, '').toUpperCase()
  const candidates = []
  if (clean) candidates.push(join(base, 'persist', `AccessoryInfo.${clean}.json`))
  candidates.push(join(base, 'persist', 'AccessoryInfo.0EEDEF1CE18A.json'))

  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const perms = parsed?.pairedClientsPermission || parsed?.pairedClientsAdminOnly
      if (perms && typeof perms === 'object') {
        const out = {}
        for (const [id, val] of Object.entries(perms)) {
          out[String(id).toUpperCase()] = Number(val) === 1 ? 'admin' : 'member_or_hub'
        }
        return out
      }
    } catch {
      // Ignore unreadable persist file
    }
  }
  return {}
}

export function resolveClientLabel(clientNames, remoteIp, pairingId) {
  if (!clientNames || typeof clientNames !== 'object') return null
  const upperId = pairingId ? String(pairingId).toUpperCase() : ''
  const shortId = upperId ? upperId.split('-')[0] : ''
  for (const [rawKey, rawLabel] of Object.entries(clientNames)) {
    const key = String(rawKey || '').trim()
    const label = String(rawLabel || '').trim()
    if (!key || !label) continue
    if (remoteIp && key === remoteIp) return label
    const upperKey = key.toUpperCase()
    if (upperId && (upperKey === upperId || (shortId && upperKey === shortId))) return label
  }
  return null
}

export function describeHapActor(connection, pairedPermissions = {}, clientNames = {}) {
  const remoteIp = normalizeIp(connection?.remoteAddress) || null
  const pairingId = connection?.username ? String(connection.username).toUpperCase() : null
  const shortPairing = pairingId ? pairingId.split('-')[0] : null
  const pairingRole = pairingId
    ? (pairedPermissions[pairingId] || 'paired_client')
    : null
  const customLabel = resolveClientLabel(clientNames, remoteIp, pairingId)

  const roleText = pairingRole === 'admin'
    ? 'Owner/Admin'
    : (pairingRole === 'member_or_hub' ? 'Home Hub / Member' : (pairingId ? 'HomeKit Client' : null))

  const parts = []
  if (customLabel) parts.push(customLabel)
  else if (roleText) parts.push(roleText)
  if (remoteIp) parts.push(remoteIp)
  if (shortPairing) parts.push(shortPairing)

  const actor = parts.length > 0
    ? `Apple Home (${parts.join(' · ')})`
    : 'Apple Home'

  return {
    direction: 'internal',
    source: 'apple_home',
    actor,
    customLabel,
    remoteIp,
    pairingId,
    pairingRole,
  }
}

export function describeExternalActor(meta = {}, switchIp = null) {
  const ip = normalizeIp(meta.senderIp) || normalizeIp(switchIp) || null
  const ua = String(meta.userAgent || '').toLowerCase()

  if (ua === 'device') {
    return {
      direction: 'external',
      source: 'wall_switch',
      transport: meta.transport || 'cloud',
      actor: ip ? `Physical Wall Switch (${ip})` : 'Physical Wall Switch',
      remoteIp: ip,
    }
  }
  if (ua === 'app') {
    return {
      direction: 'external',
      source: 'ewelink_app',
      transport: meta.transport || 'cloud',
      actor: 'eWeLink App (Cloud)',
      remoteIp: ip,
    }
  }
  if (meta.transport === 'lan') {
    return {
      direction: 'external',
      source: 'lan_external',
      transport: 'lan',
      actor: ip ? `Physical Switch / LAN (${ip})` : 'Physical Switch / LAN',
      remoteIp: ip,
    }
  }
  return {
    direction: 'external',
    source: 'cloud_external',
    transport: meta.transport || 'cloud',
    actor: 'External / eWeLink Cloud',
    remoteIp: ip,
  }
}

export function pruneHistory(events, nowMs = Date.now(), windowMs = HISTORY_WINDOW_MS) {
  if (!Array.isArray(events)) return []
  const cutoff = nowMs - windowMs
  const kept = events.filter((item) => item && typeof item === 'object' && Number.isFinite(item.ts) && item.ts >= cutoff)
  kept.sort((a, b) => a.ts - b.ts)
  if (kept.length > MAX_HISTORY_ENTRIES) {
    return kept.slice(kept.length - MAX_HISTORY_ENTRIES)
  }
  return kept
}

export function loadHistory(path, nowMs = Date.now(), windowMs = HISTORY_WINDOW_MS) {
  if (!path) return []
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const list = Array.isArray(parsed) ? parsed : parsed?.events
    return pruneHistory(list, nowMs, windowMs)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    return []
  }
}

export function saveHistory(path, events, nowMs = Date.now(), windowMs = HISTORY_WINDOW_MS) {
  if (!path) return []
  const pruned = pruneHistory(events, nowMs, windowMs)
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeSeq += 1
  const tmpPath = `${path}.tmp-${process.pid}-${writeSeq}`
  const payload = JSON.stringify({
    windowHours: Math.round(windowMs / 3600000),
    updatedAt: new Date(nowMs).toISOString(),
    events: pruned,
  }, null, 2)
  writeFileSync(tmpPath, payload, { mode: 0o600 })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, path)
  return pruned
}

function readTailUtf8(filePath, maxBytes = 512 * 1024) {
  try {
    const size = statSync(filePath).size
    if (size <= 0) return ''
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    const fd = openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(length)
      const bytesRead = readSync(fd, buf, 0, length, start)
      return buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
}

export function backfillFromHomebridgeLog(logPath, devices = [], nowMs = Date.now(), windowMs = HISTORY_WINDOW_MS) {
  if (!logPath || !existsSync(logPath)) return []
  const text = readTailUtf8(logPath)
  if (!text) return []

  const cutoff = nowMs - windowMs
  const byName = new Map()
  for (const dev of devices) {
    if (dev?.name) byName.set(dev.name.toLowerCase(), dev)
    if (dev?.names && typeof dev.names === 'object') {
      for (const [idx, chName] of Object.entries(dev.names)) {
        if (chName) byName.set(String(chName).toLowerCase(), { ...dev, _channelOutlet: Number(idx) - 1, _channelName: chName })
      }
    }
  }

  const out = []
  let seq = 0
  // Strip ANSI color escape codes if present in homebridge.log
  const cleanText = text.replace(/\x1B\[[0-9;]*m/g, '')
  for (const line of cleanText.split(/\r?\n/)) {
    const prefix = line.match(/^\[([^\]]+)\]\s+\[eWeLink\]\s+(.+)$/)
    if (!prefix) continue
    const ts = Date.parse(prefix[1])
    if (!Number.isFinite(ts) || ts < cutoff || ts > nowMs + 60000) continue
    const body = prefix[2].trim()

    let name = null
    let state = null
    let transport = 'lan'
    let ok = true
    let detail = ''

    let m = body.match(/^(.+?)\s+set\s+(on|off)\s+on\s+LAN$/i)
    if (m) {
      name = m[1].trim()
      state = m[2].toLowerCase()
      transport = 'lan'
      detail = 'LAN (log backfill)'
    } else if ((m = body.match(/^(.+?)\s+set\s+(on|off)\s+via\s+Cloud$/i))) {
      name = m[1].trim()
      state = m[2].toLowerCase()
      transport = 'cloud'
      detail = 'Cloud (log backfill)'
    } else if ((m = body.match(/^(.+?)\s+LAN missed \((.+?)\),\s*cloud accepted$/i))) {
      name = m[1].trim()
      state = 'toggle'
      transport = 'cloud'
      detail = `Cloud fallback (${m[2]})`
    } else if ((m = body.match(/^(.+?)\s+command failed \((.+)\)$/i))) {
      name = m[1].trim()
      state = 'failed'
      transport = 'none'
      ok = false
      detail = m[2]
    } else {
      continue
    }

    const matched = byName.get(name.toLowerCase())
    seq += 1
    out.push({
      id: `${ts}-bf-${seq}`,
      ts,
      iso: new Date(ts).toISOString(),
      deviceId: matched?.deviceId || null,
      deviceName: matched?.name || name,
      outlet: matched?._channelOutlet ?? 'single',
      channelName: matched?._channelName || name,
      state,
      direction: 'internal',
      source: 'apple_home',
      transport,
      actor: 'Apple Home (prior log)',
      remoteIp: null,
      pairingId: null,
      pairingRole: null,
      ok,
      detail,
    })
  }
  return pruneHistory(out, nowMs, windowMs)
}

export class ActivityHistory {
  constructor(options = {}) {
    this.path = options.path !== undefined ? options.path : defaultHistoryPath(options.storagePath)
    this.windowMs = Number(options.windowMs) > 0 ? Number(options.windowMs) : HISTORY_WINDOW_MS
    this.now = options.now || (() => Date.now())
    this.events = []
    this.seq = 0
    this.saveTimer = null
  }

  init({ backfillLogPath = null, devices = [] } = {}) {
    const nowMs = this.now()
    const fileExisted = this.path ? existsSync(this.path) : false
    this.events = loadHistory(this.path, nowMs, this.windowMs)
    if (!fileExisted && this.events.length === 0 && backfillLogPath) {
      const imported = backfillFromHomebridgeLog(backfillLogPath, devices, nowMs, this.windowMs)
      if (imported.length > 0) {
        this.events = imported
        this.flush()
      }
    }
    return this.events
  }

  record(entry) {
    const nowMs = Number.isFinite(entry?.ts) ? Number(entry.ts) : this.now()
    this.seq += 1
    const record = {
      id: entry?.id || `${nowMs}-${this.seq}`,
      ts: nowMs,
      iso: new Date(nowMs).toISOString(),
      deviceId: entry?.deviceId || null,
      deviceName: entry?.deviceName || 'Switch',
      outlet: entry?.outlet ?? 'single',
      channelName: entry?.channelName || entry?.deviceName || 'Switch',
      state: String(entry?.state || 'unknown'),
      direction: entry?.direction === 'external' ? 'external' : 'internal',
      source: entry?.source || 'unknown',
      transport: entry?.transport || null,
      actor: entry?.actor || (entry?.direction === 'external' ? 'External' : 'Apple Home'),
      remoteIp: entry?.remoteIp || null,
      pairingId: entry?.pairingId || null,
      pairingRole: entry?.pairingRole || null,
      ok: entry?.ok !== false,
      detail: entry?.detail || '',
    }
    this.events.push(record)
    this.events = pruneHistory(this.events, nowMs, this.windowMs)
    this.saveSoon()
    return record
  }

  // When a physical wall switch or the eWeLink app toggles a relay, LAN mDNS
  // often arrives 20-300ms before the CoolKit WS frame that carries userAgent
  // ('device' vs 'app'). Upgrading the matching recent external entry avoids
  // duplicate rows while capturing exact external attribution.
  enrichRecentExternal({ deviceId, outlet, state, meta, switchIp = null, withinMs = 2500 }) {
    const nowMs = this.now()
    const described = describeExternalActor(meta, switchIp)
    if (described.source !== 'wall_switch' && described.source !== 'ewelink_app') {
      return null
    }
    for (let i = this.events.length - 1; i >= 0; i -= 1) {
      const ev = this.events[i]
      if (nowMs - ev.ts > withinMs) break
      const sameOutlet = String(ev.outlet) === String(outlet)
        || (ev.outlet === 'single' && outlet === 0)
        || (ev.outlet === 0 && outlet === 'single')
      if (ev.direction === 'external' && ev.deviceId === deviceId && sameOutlet && ev.state === state) {
        ev.source = described.source
        ev.actor = described.actor
        if (!ev.remoteIp && described.remoteIp) ev.remoteIp = described.remoteIp
        if (ev.transport === 'lan' && meta?.transport === 'cloud') {
          ev.detail = ev.detail ? `${ev.detail} + Cloud (${meta.userAgent})` : `LAN + Cloud (${meta.userAgent})`
        }
        this.saveSoon()
        return ev
      }
    }
    return null
  }

  list(nowMs = this.now()) {
    this.events = pruneHistory(this.events, nowMs, this.windowMs)
    return [...this.events]
  }

  saveSoon() {
    if (!this.path) return
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      this.flush()
    }, 400)
    this.saveTimer.unref?.()
  }

  flush() {
    clearTimeout(this.saveTimer)
    this.saveTimer = null
    if (!this.path) return []
    try {
      this.events = saveHistory(this.path, this.events, this.now(), this.windowMs)
    } catch {
      // Keep in-memory events intact even if disk is temporarily read-only
    }
    return this.events
  }
}
