import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { arch, hostname, platform as osPlatform } from 'node:os'
import { join } from 'node:path'

import { CloudLink } from './cloud.js'
import {
  defaultCloudControlPath,
  defaultCloudStatusPath,
  normalizeCloudControl,
  readCloudControl,
  writeCloudControl,
  writeCloudStatus,
} from './cloud-control.js'
import {
  ActivityHistory,
  defaultHistoryPath,
  describeExternalActor,
  describeHapActor,
  loadHapPairedPermissions,
} from './history.js'
import { kindOf } from './kinds.js'
import { LanControl } from './lan.js'
import { FrigateMotionController } from './motion-automation.js'
import {
  authorizeCommand,
  DEFAULT_CHECKOUT_URL,
  defaultBridgeIdPath,
  defaultLicensePath,
  isValidLicenseKeyFormat,
  keyHashOf,
  persistBridgeId,
  purgeLicenseEnvelope,
  readLicenseEnvelope,
  readPersistedBridgeId,
  saveLicenseEnvelope,
  syncLicense,
} from './license.js'
import {
  defaultCachePath,
  defaultMotionDeadlinesPath,
  defaultRegistryPath,
  importFromAccessoryCache,
  loadMotionDeadlines,
  loadRegistry,
  mergeCloudDevice,
  sanitizeHapName,
  saveMotionDeadlines,
  saveRegistry,
} from './registry.js'

export const PLUGIN_NAME = 'homebridge-ewelink-reach'
export const PLATFORM_NAME = 'eWeLink'
export const PLUGIN_VERSION = '1.0.9'

const SET_BUDGET_MS = 2500
const LAN_WITH_CLOUD_MAX_MS = 1200
const LAN_BACKOFF_AFTER_FAILS = 2
const LAN_BACKOFF_MS = 10 * 60 * 1000
const LAN_HEALTH_INTERVAL_MS = 5 * 60 * 1000
const LAN_SILENT_MAX_MS = 5 * 60 * 1000
const LAN_OFFLINE_AFTER_MISSES = 2
const OFFLINE_CONFIRM_DELAYS_MS = [10 * 1000, 10 * 1000, 10 * 1000]
const OFFLINE_CONFIRM_PROBE_MS = 2500
const COMMAND_OFFLINE_AFTER_FAILS = 2
const LICENSE_AUTH_REJECT_PURGE_AFTER = 2
const LICENSE_AUTH_REJECT_MIN_GAP_MS = 30 * 60 * 1000
const LICENSE_CLOUD_UP_REFRESH_SKIP_MS = 60 * 1000
const LICENSE_REFRESH_REQUEST_COOLDOWN_MS = 5 * 60 * 1000
const AUTO_OFF_BOOT_GRACE_MS = 3000
const CLOUD_STATE_REFRESH_COOLDOWN_MS = 15 * 1000
const CLOUD_DEVICE_SYNC_INTERVAL_MS = 15 * 60 * 1000
const CLOUD_CONTROL_POLL_MS = 2000
const DEFAULT_AUTO_OFF_MINUTES = 60
const AUTO_OFF_RETRY_MS = 30 * 1000
const INTERNAL_ECHO_WINDOW_MS = 4000
const ALWAYS_ON_RESTORE_DELAY_MS = 350
const ALWAYS_ON_RETRY_COOLDOWN_MS = 5000
const LICENSE_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000
const LICENSE_WARN_INTERVAL_MS = 10 * 60 * 1000
const HIGH_WATER_PERSIST_MS = 60 * 60 * 1000

export function loadDevices(config = {}, io = {}) {
  const read = io.loadRegistry || loadRegistry
  const pull = io.importFromAccessoryCache || importFromAccessoryCache
  const write = io.saveRegistry || saveRegistry
  const storagePath = io.storagePath
  const path = io.registryPath || defaultRegistryPath(storagePath)
  let devices = read(path)
  if (devices.length === 0) {
    devices = pull(io.cachePath || defaultCachePath(storagePath, config._bridge?.username))
    if (devices.length > 0) write(path, devices)
  }
  for (const device of devices) {
    device.name = sanitizeHapName(device.name, device.deviceId)
    if (device.names && typeof device.names === 'object') {
      for (const [k, v] of Object.entries(device.names)) {
        device.names[k] = sanitizeHapName(v, `${device.name} ${k}`)
      }
    }
  }
  for (const [deviceId, ip] of Object.entries(config.ipMap || {})) {
    const device = devices.find((item) => item.deviceId === deviceId)
    if (device && ip) device.ip = ip
  }
  return devices
}

export default class Platform {
  // Homebridge passes strictly (log, config, api). Optional 4th `_runtime` is ONLY
  // reachable from programmatic tests — NEVER from user `config.json` (zero config bypass).
  constructor(log, config, api, _runtime = {}) {
    this.log = log
    this.config = config
    this.api = api
    this.runtime = _runtime || {}
    this.cached = new Map()
    this.live = new Map()
    this.devices = []
    this.alwaysOnTimers = new Map()
    this.alwaysOnLastAttempt = new Map()
    this.autoOffTimers = new Map()
    this.lanFailCounts = new Map()
    this.commandFailCounts = new Map()
    this.offlineConfirms = new Map()
    this.offlineConfirmDelaysMs = OFFLINE_CONFIRM_DELAYS_MS
    this.autoOffStalled = new Set()
    this.autoOffNotBeforeMs = 0
    this.licenseAuthRejects = 0
    this.licenseFirstRejectAt = 0
    this.lastLicenseRefreshDoneAt = 0
    this.licenseRefreshInFlight = null
    this.lastLicenseRefreshRequestAt = 0
    this.persistedBridgeId = undefined
    this.licenseEnvState = undefined
    this.lanBackoffUntil = new Map()
    this.lanProbeMisses = new Map()
    this.lastLanSeenAt = new Map()
    this.pendingInternal = new Map()
    this.motionStates = new Map()
    this.pairedPermissions = {}
    this._cachedBridgeId = null
    this.highWaterMs = 0
    this.savedHighWaterMs = 0
    this.lastLicenseWarnAt = 0
    this.lastCloudStateRefreshAt = 0
    this.cloudRefreshInFlight = null
    this.stopped = false
    this.licenseTimer = null
    this.lanHealthTimer = null
    this.cloudSyncTimer = null
    this.cloudControlTimer = null
    this.frigateMotion = null
    this.lastCloudControlMtime = 0
    this.lastResumeRequestedAt = 0
    this.cloudPauseUntil = null
    this.saveTimer = null
    this.history = new ActivityHistory({
      path: this.historyFilePath(),
      now: () => this.nowMs(),
    })

    if (!api) return
    if (!config) {
      this.log?.warn?.('eWeLink Reach: no platform configuration found; skipping startup.')
      return
    }
    this.api.on('didFinishLaunching', () => this.boot().catch((error) => {
      this.log.error(`boot error, bridge stays up: ${error.message}`)
    }))
    this.api.on?.('shutdown', () => this.shutdown())
  }

  nowMs() {
    if (this.now) {
      const val = this.now()
      return val instanceof Date ? val.getTime() : Number(val)
    }
    return Date.now()
  }

  storagePath() {
    return typeof this.api?.user?.storagePath === 'function'
      ? this.api.user.storagePath()
      : undefined
  }

  registryFilePath() {
    return this.runtime.registryPath || defaultRegistryPath(this.storagePath())
  }

  licenseFilePath() {
    return this.runtime.licensePath || defaultLicensePath(this.storagePath())
  }

  historyFilePath() {
    if (this.runtime.historyPath !== undefined) return this.runtime.historyPath
    const sp = this.storagePath()
    return sp ? defaultHistoryPath(sp) : null
  }

  cloudControlFilePath() {
    if (this.runtime.cloudControlPath !== undefined) return this.runtime.cloudControlPath
    const sp = this.storagePath()
    return sp ? defaultCloudControlPath(sp) : null
  }

  cloudStatusFilePath() {
    if (this.runtime.cloudStatusPath !== undefined) return this.runtime.cloudStatusPath
    // A test that redirects cloud-control.json must not also write into real storage.
    if (this.runtime.cloudControlPath !== undefined) return null
    const sp = this.storagePath()
    return sp ? defaultCloudStatusPath(sp) : null
  }

  motionDeadlinesFilePath() {
    if (this.runtime.motionDeadlinesPath !== undefined) return this.runtime.motionDeadlinesPath
    const sp = this.storagePath()
    return sp ? defaultMotionDeadlinesPath(sp) : null
  }

  bridgeIdFilePath() {
    if (this.runtime.bridgeIdPath !== undefined) return this.runtime.bridgeIdPath
    const sp = this.storagePath()
    return sp ? defaultBridgeIdPath(sp) : null
  }

  effectiveCloudAutoReconnect(control) {
    if (control && typeof control.autoReconnect === 'boolean') return control.autoReconnect
    return this.config?.cloudAutoReconnect !== false
  }

  persistCloudRuntimeState(status) {
    if (this.stopped) return
    // Runtime status has its own file: rewriting cloud-control.json from here raced with
    // UI writes (pause / resume / autoReconnect) and could swallow them.
    const path = this.cloudStatusFilePath()
    if (!path) return
    try {
      const s = status || this.cloud?.getStatus?.() || {}
      writeCloudStatus(path, {
        cloudUp: s.up === true,
        paused: s.paused === true,
        autoReconnect: s.autoReconnect !== false,
        hasCredentials: s.hasCredentials !== false,
        lastReason: s.lastReason || null,
        updatedAt: this.nowMs(),
      })
    } catch { /* non-fatal */ }
  }

  applyCloudControl(control, { fromBoot = false } = {}) {
    if (!control || this.stopped) return
    const now = this.nowMs()
    const path = this.cloudControlFilePath()
    let paused = control.paused === true
    let pauseUntil = control.pauseUntil || null

    if (paused && pauseUntil && now >= pauseUntil) {
      paused = false
      pauseUntil = null
      if (path) {
        try {
          writeCloudControl(path, {
            paused: false,
            pausedAt: null,
            pauseUntil: null,
            reason: null,
            updatedAt: now,
          })
        } catch { /* ignore */ }
      }
    }
    this.cloudPauseUntil = paused ? pauseUntil : null

    const prevAutoReconnect = this.cloud?.autoReconnect
    const desiredAutoReconnect = this.effectiveCloudAutoReconnect(control)
    this.cloud?.setAutoReconnect?.(desiredAutoReconnect)

    if (paused) {
      if (this.cloud && !this.cloud.paused) {
        void this.cloud.pause(control.reason || 'paused for eWeLink app pairing')
        this.history.record({
          ts: now,
          deviceId: 'cloud',
          deviceName: 'eWeLink Cloud',
          outlet: 'status',
          channelName: 'eWeLink Cloud',
          state: 'paused',
          direction: 'internal',
          source: 'cloud_control',
          transport: 'cloud',
          actor: 'Pairing Mode',
          ok: true,
          detail: pauseUntil
            ? `Cloud paused until ${new Date(pauseUntil).toLocaleTimeString()} (LAN stays active)`
            : 'Cloud paused & auto-reconnect off (LAN stays active)',
        })
      }
      return
    }

    const resumeRequestedAt = Number(control.resumeRequestedAt) || 0
    const resumeTriggered = resumeRequestedAt > this.lastResumeRequestedAt
    if (resumeTriggered) this.lastResumeRequestedAt = resumeRequestedAt

    const autoReconnectTurnedOn = prevAutoReconnect === false && desiredAutoReconnect === true
    if (!fromBoot && this.cloud) {
      if (this.cloud.paused || ((resumeTriggered || autoReconnectTurnedOn) && !this.cloud.up)) {
        this.history.record({
          ts: now,
          deviceId: 'cloud',
          deviceName: 'eWeLink Cloud',
          outlet: 'status',
          channelName: 'eWeLink Cloud',
          state: 'resumed',
          direction: 'internal',
          source: 'cloud_control',
          transport: 'cloud',
          actor: 'Pairing Mode',
          ok: true,
          detail: 'Resuming eWeLink Cloud & syncing devices',
        })
        void this.cloud.resume({ reconnect: true }).then((up) => {
          if (up) this.refreshLicenseAfterCloudUp()
        })
      } else if ((resumeTriggered || autoReconnectTurnedOn) && this.cloud.up && typeof this.cloud.fetchDevices === 'function') {
        void this.cloud.fetchDevices().catch(() => {})
      }
    }
  }

  pollCloudControl() {
    if (this.stopped || !this.cloud) return
    const path = this.cloudControlFilePath()
    if (!path) return
    const now = this.nowMs()
    const timerExpired = Boolean(this.cloud.paused && this.cloudPauseUntil && now >= this.cloudPauseUntil)
    let mtime = 0
    try {
      mtime = statSync(path).mtimeMs
    } catch {
      if (!timerExpired) return
    }
    if (!timerExpired && mtime === this.lastCloudControlMtime) return
    this.lastCloudControlMtime = mtime
    const control = readCloudControl(path)
    this.applyCloudControl(control)
  }

  diskHighWaterMs() {
    try {
      const mtime = statSync(this.registryFilePath()).mtimeMs
      return Number.isFinite(mtime) ? mtime : 0
    } catch {
      return 0
    }
  }

  computeBridgeFingerprint(host, bridgeUser) {
    const fingerprint = createHash('sha256')
      .update([
        host,
        arch(),
        osPlatform(),
        this.storagePath() || '',
        bridgeUser || '',
      ].join('|'), 'utf8')
      .digest('hex')
      .slice(0, 24)
      .toUpperCase()
    return `HB-${fingerprint}`
  }

  // The bridge id is derived from os.hostname() the first time only, then frozen in
  // storage: a renamed host or a changed mDNS suffix must never orphan a signed grant.
  persistedBridgeIdValue() {
    if (this.persistedBridgeId !== undefined) return this.persistedBridgeId
    const path = this.bridgeIdFilePath()
    this.persistedBridgeId = path
      ? readPersistedBridgeId(path, this.config?._bridge?.username || '')
      : null
    return this.persistedBridgeId
  }

  candidateBridgeIds() {
    if (this.runtime.bridgeId) return [String(this.runtime.bridgeId)]
    const persisted = this.persistedBridgeIdValue()
    if (persisted) return [persisted]
    const rawHost = String(hostname() || '')
    const baseHost = rawHost.replace(/\.local\.?$/i, '')
    const hosts = [...new Set([rawHost, baseHost, baseHost ? `${baseHost}.local` : ''].filter(Boolean))]
    const users = [...new Set([this.config?._bridge?.username || '', ''])]
    const ids = []
    for (const h of hosts) {
      for (const u of users) ids.push(this.computeBridgeFingerprint(h, u))
    }
    return [...new Set(ids)]
  }

  bridgeId() {
    if (this.runtime.bridgeId) return String(this.runtime.bridgeId)
    const candidates = this.candidateBridgeIds()
    let id
    if (this.license?.bridgeId && candidates.includes(this.license.bridgeId)) {
      id = this.license.bridgeId
    } else if (this._cachedBridgeId && candidates.includes(this._cachedBridgeId)) {
      id = this._cachedBridgeId
    } else {
      id = candidates[0] || this.computeBridgeFingerprint(hostname(), '')
    }
    this._cachedBridgeId = id
    this.persistBridgeIdOnce(id)
    return id
  }

  // Freeze the bridge id exactly once, and only when we KNOW what to freeze:
  //  - a cached grant bound to one of the hostname candidates -> that candidate (it is not
  //    necessarily the first one), because that is the id the grant verifies against;
  //  - license.json genuinely absent (ENOENT) or an explicit purge envelope -> the current
  //    computed id (nothing is bound to anything else);
  //  - license.json present but unreadable / corrupt, or a grant bound to none of the
  //    candidates -> persist nothing and keep using every candidate.
  persistBridgeIdOnce(bridgeId) {
    if (this.persistedBridgeId || this.runtime.bridgeId) return
    // Wait until boot() has read the cached grant.
    if (this.license === undefined || this.licenseEnvState === undefined) return
    const candidates = this.candidateBridgeIds()
    let toFreeze = null
    if (this.license?.bridgeId) {
      if (candidates.includes(this.license.bridgeId)) toFreeze = this.license.bridgeId
    } else if (this.licenseEnvState === 'absent' || this.licenseEnvState === 'purged') {
      toFreeze = bridgeId
    }
    if (!toFreeze) return
    const path = this.bridgeIdFilePath()
    if (!path) return
    try {
      persistBridgeId(path, this.config?._bridge?.username || '', toFreeze)
      this.persistedBridgeId = toFreeze
      this._cachedBridgeId = toFreeze
    } catch (error) {
      this.log?.warn?.(`bridge id not persisted: ${error.message}`)
    }
  }

  deviceById(deviceId) {
    return this.devices.find((item) => item.deviceId === deviceId) || null
  }

  channelLabelFor(device, outlet) {
    if (!device) return 'Switch'
    const kind = kindOf(device.uiid)
    if (kind === 'multi') {
      if (outlet === 'all') return `${device.name} (All)`
      const num = Number(outlet)
      if (Number.isInteger(num) && num >= 0) {
        return device.names?.[String(num + 1)] || `${device.name} ${num + 1}`
      }
    }
    return device.name || device.deviceId || 'Switch'
  }

  isDeviceReachable(device) {
    if (!device) return false
    if (device.lanOnline === true) return true
    if (Boolean(this.cloud?.up) && device.cloudOnline === true) return true
    if (this.offlineConfirms.has(device.deviceId)) return true
    if (device.online === false) return false
    if (device.cloudOnline === false && device.lanOnline !== true) return false
    return true
  }

  deviceCharacteristicEntries(deviceId) {
    const prefix = `${deviceId}:`
    const list = []
    for (const [key, characteristic] of this.live.entries()) {
      if (key.startsWith(prefix)) {
        list.push([key.slice(prefix.length), characteristic])
      }
    }
    return list
  }

  pushDeviceOfflineToHap(device) {
    if (!device || !this.api?.hap) return
    const err = this.communicationFailure()
    for (const [, characteristic] of this.deviceCharacteristicEntries(device.deviceId)) {
      // Only mark statusCode = -70402 ("No Response"). The last known value is kept: writing
      // `false` first showed a lit lamp as OFF in Apple Home, and a fake OFF is a lie that
      // can trigger automations. onGet already throws -70402 while the device is unreachable.
      characteristic.updateValue?.(err)
    }
  }

  restoreDeviceOnlineInHap(device) {
    if (!device) return
    const kind = kindOf(device.uiid)
    if (kind === 'motion') {
      const motionVal = Boolean(this.motionStates.get(device.deviceId))
      this.setChar(`${device.deviceId}:motion`, motionVal)
      return
    }
    if (kind === 'multi') {
      const count = Math.max(device.channels || 1, 1)
      for (let i = 0; i < count; i += 1) {
        const val = this.isAlwaysOn(device) ? true : this.outletBooleanState(device, i, false)
        this.setChar(`${device.deviceId}:${i}`, val)
      }
      const allVal = this.isAlwaysOn(device) ? true : this.outletBooleanState(device, 'all', false)
      this.setChar(`${device.deviceId}:all`, allVal)
      return
    }
    const val = this.isAlwaysOn(device) ? true : this.outletBooleanState(device, 'single', false)
    this.setChar(`${device.deviceId}:single`, val)
    this.setChar(`${device.deviceId}:0`, val)
  }

  // The cloud reports a switch offline every time it re-associates to Wi-Fi, usually for
  // 5-30s. One short TCP probe on a lossy link cannot tell that from an unplugged switch,
  // so probe again for ~30s, with a timeout that survives a lost SYN, before "No Response".
  // Commands are still really sent meanwhile. Any sign of life (setDeviceOnline) cancels it.
  verifyCloudOffline(device, meta = {}) {
    const { deviceId } = device
    if (this.offlineConfirms.has(deviceId)) return
    const wasOnline = device.online === true
    const entry = { timer: null }
    this.offlineConfirms.set(deviceId, entry)
    const isCurrent = () => !this.stopped && this.offlineConfirms.get(deviceId) === entry
    const attempt = async (index) => {
      const alive = await this.lan.probeReachable(deviceId, index === 0 ? 650 : OFFLINE_CONFIRM_PROBE_MS)
      if (!isCurrent()) return
      if (alive) {
        device.lanOnline = true
        this.setDeviceOnline(device, true, { silentHistory: true, bootSync: Boolean(meta.bootSync), detail: `LAN ${device.ip}` })
        this.restoreDeviceOnlineInHap(device)
        return
      }
      device.lanOnline = false
      const delay = wasOnline ? this.offlineConfirmDelaysMs[index] : undefined
      if (delay === undefined) {
        this.offlineConfirms.delete(deviceId)
        this.setDeviceOnline(device, false, meta)
        return
      }
      entry.timer = setTimeout(() => void attempt(index + 1), delay)
      entry.timer.unref?.()
    }
    void attempt(0)
  }

  cancelOfflineConfirm(deviceId) {
    clearTimeout(this.offlineConfirms.get(deviceId)?.timer)
    this.offlineConfirms.delete(deviceId)
  }

  // One failed command (a Wi-Fi hiccup, a slow cloud ack) is not proof that the device is
  // gone. Offline needs consecutive failures; any success clears the count (setDeviceOnline).
  noteCommandFailure(device) {
    const count = (this.commandFailCounts.get(device.deviceId) || 0) + 1
    this.commandFailCounts.set(device.deviceId, count)
    return count
  }

  setDeviceOnline(device, isOnline, meta = {}) {
    if (!device) return
    const prevKnown = device.online
    this.cancelOfflineConfirm(device.deviceId)
    if (isOnline) {
      this.commandFailCounts.delete(device.deviceId)
      device.online = true
      device.lastSeenAt = new Date(this.nowMs()).toISOString()
      delete device.offlineReason
      if (prevKnown === false) {
        this.restoreDeviceOnlineInHap(device)
        if (!meta.bootSync && !meta.hasFreshState) {
          this.requestLiveDeviceRefresh(device)
        }
        const detail = meta.detail || (device.ip ? `LAN ${device.ip}` : 'Cloud')
        this.log?.info?.(`${device.name} is back ONLINE (${detail})`)
        if (!meta.silentHistory) {
          this.history.record({
            ts: this.nowMs(),
            deviceId: device.deviceId,
            deviceName: device.name,
            outlet: 'status',
            channelName: device.name,
            state: 'online',
            direction: 'external',
            source: meta.source || 'connectivity',
            transport: meta.transport || (device.lanOnline ? 'lan' : 'cloud'),
            actor: meta.actor || 'Device Reconnected',
            remoteIp: device.ip || null,
            ok: true,
            detail,
          })
        }
        this.saveSoon()
      } else if (prevKnown === undefined) {
        this.saveSoon()
      }
      // An overdue auto-off that stalled while the device was unreachable runs now.
      if (this.autoOffStalled.delete(device.deviceId)) this.syncAllAutoOffTimers(device)
      return
    }

    device.online = false
    const detail = meta.detail || 'Unreachable on LAN & Cloud'
    device.offlineReason = detail
    this.pushDeviceOfflineToHap(device)
    if (prevKnown !== false) {
      this.log?.warn?.(`${device.name} is OFFLINE (${detail}) — marked No Response in Apple Home`)
      if (!meta.silentHistory && !meta.bootSync) {
        this.history.record({
          ts: this.nowMs(),
          deviceId: device.deviceId,
          deviceName: device.name,
          outlet: 'status',
          channelName: device.name,
          state: 'offline',
          direction: 'external',
          source: meta.source || 'connectivity',
          transport: meta.transport || 'none',
          actor: meta.actor || 'Device Disconnected',
          remoteIp: device.ip || null,
          ok: false,
          detail,
        })
      }
      this.saveSoon()
    }
  }

  markInternalIntent(device, outlet, targetBool) {
    if (!device) return
    const expiresAt = this.nowMs() + INTERNAL_ECHO_WINDOW_MS
    if (outlet === 'all') {
      const count = Math.max(device.channels || 1, 1)
      for (let i = 0; i < count; i += 1) {
        this.pendingInternal.set(`${device.deviceId}:${i}`, { targetBool: Boolean(targetBool), expiresAt })
      }
      this.pendingInternal.set(`${device.deviceId}:all`, { targetBool: Boolean(targetBool), expiresAt })
      return
    }
    const idx = outlet === 'single' ? 0 : Number(outlet)
    this.pendingInternal.set(`${device.deviceId}:${idx}`, { targetBool: Boolean(targetBool), expiresAt })
  }

  clearInternalIntent(device, outlet) {
    if (!device) return
    if (outlet === 'all') {
      const count = Math.max(device.channels || 1, 1)
      for (let i = 0; i < count; i += 1) {
        this.pendingInternal.delete(`${device.deviceId}:${i}`)
      }
      this.pendingInternal.delete(`${device.deviceId}:all`)
      return
    }
    const idx = outlet === 'single' ? 0 : Number(outlet)
    this.pendingInternal.delete(`${device.deviceId}:${idx}`)
  }

  requestLiveDeviceRefresh(device) {
    if (this.stopped || !device) return
    if (kindOf(device.uiid) !== 'motion') {
      this.lan?.queryDevice?.(device.deviceId)
    }
    if (!this.cloud?.up || typeof this.cloud?.fetchDevices !== 'function') return
    if (this.cloudRefreshInFlight) return
    const now = this.nowMs()
    if (now - this.lastCloudStateRefreshAt < CLOUD_STATE_REFRESH_COOLDOWN_MS) return
    this.lastCloudStateRefreshAt = now
    this.cloudRefreshInFlight = Promise.resolve()
      .then(() => this.cloud.fetchDevices())
      .catch(() => {})
      .finally(() => {
        this.cloudRefreshInFlight = null
      })
  }

  hasMatchingInternalIntent(deviceId, outletIdx, nextBool, changed = false) {
    const key = `${deviceId}:${outletIdx}`
    const entry = this.pendingInternal.get(key)
    if (!entry) return false
    if (this.nowMs() > entry.expiresAt) {
      this.pendingInternal.delete(key)
      return false
    }
    if (entry.targetBool === Boolean(nextBool)) {
      this.pendingInternal.delete(key)
      return true
    }
    if (changed) {
      this.pendingInternal.delete(key)
    }
    return false
  }

  isAlwaysOn(device) {
    const list = this.config?.alwaysOnDevices
    if (!device || !Array.isArray(list) || list.length === 0) return false
    const id = String(device.deviceId || '').trim().toLowerCase()
    const name = String(device.name || '').trim().toLowerCase()
    return list.some((entry) => {
      const target = String(entry || '').trim().toLowerCase()
      return Boolean(target) && (target === id || target === name)
    })
  }

  alwaysOnOutletFor(device) {
    const kind = kindOf(device.uiid)
    if (kind === 'multi') return 'all'
    if (kind === 'single') return 'single'
    return 0
  }

  isDeviceCurrentlyOff(device) {
    if (!device) return false
    const kind = kindOf(device.uiid)
    if (kind === 'motion') return false
    if (kind === 'multi') {
      const count = Math.max(device.channels || 1, 1)
      for (let i = 0; i < count; i += 1) {
        if (device.outlets?.[i] === 'off') return true
      }
      return false
    }
    return device.outlets?.[0] === 'off'
  }

  scheduleAlwaysOnRestore(device, reason = 'state reported off') {
    if (!this.isAlwaysOn(device)) return
    if (!this.isDeviceReachable(device)) return
    const deviceId = device.deviceId
    if (this.alwaysOnTimers.has(deviceId)) return
    const lastTry = this.alwaysOnLastAttempt.get(deviceId) || 0
    const elapsed = Date.now() - lastTry
    const waitMs = elapsed < ALWAYS_ON_RETRY_COOLDOWN_MS
      ? ALWAYS_ON_RETRY_COOLDOWN_MS - elapsed
      : ALWAYS_ON_RESTORE_DELAY_MS
    const timer = setTimeout(async () => {
      this.alwaysOnTimers.delete(deviceId)
      const liveDevice = this.deviceById(deviceId) || device
      if (!this.isAlwaysOn(liveDevice)) return
      if (!this.isDeviceCurrentlyOff(liveDevice)) return
      this.alwaysOnLastAttempt.set(deviceId, Date.now())
      const outlet = this.alwaysOnOutletFor(liveDevice)
      try {
        await this.command(liveDevice, outlet, true, {
          direction: 'internal',
          source: 'always_on',
          actor: `Always-On Guard (${reason})`,
        })
        this.log.info(`${liveDevice.name} auto-restored to ON (Always-On: ${reason})`)
      } catch {
        // Retry once after cooldown if device/network recovers
      }
    }, waitMs)
    timer.unref?.()
    this.alwaysOnTimers.set(deviceId, timer)
  }

  outletArgFor(device, outletIdx) {
    return kindOf(device?.uiid) === 'single' ? 'single' : outletIdx
  }

  parseAutoOffRules() {
    const list = this.config?.autoOffDevices
    if (!Array.isArray(list) || list.length === 0) return []
    const configuredDefault = Number(this.config?.autoOffMinutes)
    const defaultMinutes = Number.isFinite(configuredDefault) && configuredDefault > 0
      ? configuredDefault
      : DEFAULT_AUTO_OFF_MINUTES
    const rules = []
    for (const entry of list) {
      if (typeof entry === 'string') {
        const trimmed = entry.trim()
        if (!trimmed) continue
        const atMatch = trimmed.match(/^(.+?)@(\d+(?:\.\d+)?)m?$/i)
        if (atMatch) {
          const mins = Number(atMatch[2])
          const target = atMatch[1].trim().toLowerCase()
          if (target && Number.isFinite(mins) && mins > 0) {
            rules.push({ target, cleanTarget: sanitizeHapName(atMatch[1], '').toLowerCase(), minutes: mins })
          }
          continue
        }
        rules.push({
          target: trimmed.toLowerCase(),
          cleanTarget: sanitizeHapName(trimmed, '').toLowerCase(),
          minutes: defaultMinutes,
        })
      } else if (entry && typeof entry === 'object') {
        const rawTarget = String(entry.device || entry.name || entry.id || '').trim()
        if (!rawTarget) continue
        const customMins = Number(entry.minutes)
        const minutes = Number.isFinite(customMins) && customMins > 0 ? customMins : defaultMinutes
        rules.push({
          target: rawTarget.toLowerCase(),
          cleanTarget: sanitizeHapName(rawTarget, '').toLowerCase(),
          minutes,
        })
      }
    }
    return rules
  }

  autoOffMinutesFor(device, outletIdx) {
    if (!device || this.isAlwaysOn(device)) return 0
    const rules = this.parseAutoOffRules()
    if (rules.length === 0) return 0
    const kind = kindOf(device.uiid)
    if (kind === 'motion') return 0
    if (kind !== 'multi' && outletIdx !== 0) return 0

    const id = String(device.deviceId || '').trim().toLowerCase()
    const devName = String(device.name || '').trim().toLowerCase()
    const cleanDevName = sanitizeHapName(device.name || '', '').toLowerCase()

    const matchesSet = (rule, candidates) => candidates.has(rule.target)
      || (Boolean(rule.cleanTarget) && candidates.has(rule.cleanTarget))

    if (kind === 'multi') {
      const chRaw = String(device.names?.[String(outletIdx + 1)] || `${device.name} ${outletIdx + 1}`).trim()
      const channelCandidates = new Set([
        chRaw.toLowerCase(),
        sanitizeHapName(chRaw, '').toLowerCase(),
        `${devName} ${outletIdx + 1}`,
        `${id}sw${outletIdx + 1}`,
        `${id}:${outletIdx}`,
      ].filter(Boolean))
      for (const rule of rules) {
        if (matchesSet(rule, channelCandidates)) return rule.minutes
      }
      const wholeDeviceCandidates = new Set([
        devName,
        cleanDevName,
        id,
        `${id}sw0`,
      ].filter(Boolean))
      for (const rule of rules) {
        if (matchesSet(rule, wholeDeviceCandidates)) return rule.minutes
      }
      return 0
    }

    const singleCandidates = new Set([
      devName,
      cleanDevName,
      id,
      `${id}swx`,
      `${id}:0`,
    ].filter(Boolean))
    for (const rule of rules) {
      if (matchesSet(rule, singleCandidates)) return rule.minutes
    }
    return 0
  }

  armAutoOffTimer(deviceId, outletIdx, minutes, waitMs) {
    const key = `${deviceId}:${outletIdx}`
    clearTimeout(this.autoOffTimers.get(key))
    const timer = setTimeout(async () => {
      this.autoOffTimers.delete(key)
      if (this.stopped) return
      const liveDevice = this.deviceById(deviceId)
      if (!liveDevice) return
      const activeMinutes = this.autoOffMinutesFor(liveDevice, outletIdx)
      if (activeMinutes <= 0) return
      const outletArg = this.outletArgFor(liveDevice, outletIdx)
      if (!this.outletBooleanState(liveDevice, outletArg, false)) {
        if (liveDevice.autoOffDeadlines) {
          delete liveDevice.autoOffDeadlines[String(outletIdx)]
          if (Object.keys(liveDevice.autoOffDeadlines).length === 0) delete liveDevice.autoOffDeadlines
          this.saveSoon()
        }
        return
      }
      const channelName = this.channelLabelFor(liveDevice, outletArg)
      const label = `${activeMinutes}m`
      try {
        await this.command(liveDevice, outletArg, false, {
          direction: 'internal',
          source: 'auto_off',
          actor: `Auto-Off Timer (${label})`,
        })
        this.log.info(`${channelName} auto-turned OFF after ${label}`)
      } catch {
        if (this.stopped || !this.outletBooleanState(liveDevice, outletArg, false)) return
        if (!this.isDeviceReachable(liveDevice)) {
          // Unreachable on LAN and cloud: a 30s retry loop only burns timers and log lines.
          // The deadline stays persisted; setDeviceOnline(true) re-runs the overdue auto-off.
          this.autoOffStalled.add(deviceId)
          return
        }
        const retryMs = Number(this.runtime.autoOffRetryMs) > 0
          ? Number(this.runtime.autoOffRetryMs)
          : AUTO_OFF_RETRY_MS
        this.armAutoOffTimer(deviceId, outletIdx, activeMinutes, retryMs)
      }
    }, waitMs)
    timer.unref?.()
    this.autoOffTimers.set(key, timer)
  }

  ruleTouchesOutlet(rule, device, outlet) {
    if (!rule || !device) return false
    const targets = this.resolveMotionTargets(rule.devices)
    if (outlet === 'all') {
      return targets.some((t) => t.device.deviceId === device.deviceId)
    }
    const outletIdx = outlet === 'single' ? 0 : Number(outlet)
    return targets.some((t) => t.device.deviceId === device.deviceId
      && (typeof t.outlet !== 'number' || t.outlet === outletIdx))
  }

  revertFailedManualOff(device, outlet) {
    if (!this.frigateMotion) return
    this.frigateMotion.noteManualOn((rule) => {
      if (!this.ruleTouchesOutlet(rule, device, outlet)) return false
      const targets = this.resolveMotionTargets(rule.devices)
      return targets.length > 0 && targets.every((t) => this.outletBooleanState(t.device, t.outlet, false))
    })
  }

  // Every state source (Apple Home, wall switch, eWeLink app, LAN, cloud, boot sync) reports
  // through syncAutoOffForOutlet, so the Frigate motion deadlines follow it from here too.
  syncMotionDeadlines(device, outletIdx) {
    if (!this.frigateMotion || this.stopped) return
    this.frigateMotion.reconcile((rule) => {
      if (!this.ruleTouchesOutlet(rule, device, outletIdx)) return undefined
      const targets = this.resolveMotionTargets(rule.devices)
      return targets.some((t) => this.outletBooleanState(t.device, t.outlet, false))
    })
  }

  syncAutoOffForOutlet(device, outletIdx, isOn) {
    if (this.stopped || !device || !Number.isInteger(outletIdx) || outletIdx < 0) return
    this.syncMotionDeadlines(device, outletIdx)
    const key = `${device.deviceId}:${outletIdx}`
    const minutes = this.autoOffMinutesFor(device, outletIdx)
    if (!isOn || minutes <= 0) {
      const existing = this.autoOffTimers.get(key)
      if (existing) {
        clearTimeout(existing)
        this.autoOffTimers.delete(key)
      }
      if (device.autoOffDeadlines && Object.prototype.hasOwnProperty.call(device.autoOffDeadlines, String(outletIdx))) {
        delete device.autoOffDeadlines[String(outletIdx)]
        if (Object.keys(device.autoOffDeadlines).length === 0) delete device.autoOffDeadlines
        this.saveSoon()
      }
      return
    }

    if (this.autoOffTimers.has(key)) return

    const now = this.nowMs()
    const durationMs = Math.max(100, Math.round(minutes * 60 * 1000))
    device.autoOffDeadlines = (device.autoOffDeadlines && typeof device.autoOffDeadlines === 'object')
      ? device.autoOffDeadlines
      : {}
    const savedDeadline = Number(device.autoOffDeadlines[String(outletIdx)])
    const deadlineMs = Number.isFinite(savedDeadline) && savedDeadline > 0
      ? savedDeadline
      : (now + durationMs)
    if (device.autoOffDeadlines[String(outletIdx)] !== deadlineMs) {
      device.autoOffDeadlines[String(outletIdx)] = deadlineMs
      this.saveSoon()
    }
    const minWaitMs = Number(this.runtime.autoOffMinWaitMs) > 0 ? Number(this.runtime.autoOffMinWaitMs) : 250
    const waitMs = Math.max(minWaitMs, deadlineMs - now, this.autoOffNotBeforeMs - now)
    this.armAutoOffTimer(device.deviceId, outletIdx, minutes, waitMs)
  }

  syncAllAutoOffTimers(device) {
    if (!device || kindOf(device.uiid) === 'motion') return
    const count = kindOf(device.uiid) === 'multi' ? Math.max(device.channels || 1, 1) : 1
    for (let i = 0; i < count; i += 1) {
      const outletArg = this.outletArgFor(device, i)
      this.syncAutoOffForOutlet(device, i, this.outletBooleanState(device, outletArg, false))
    }
  }

  removeDeletedDevice(deviceId) {
    if (!deviceId) return false
    const existingDevice = this.deviceById(deviceId)
    const expectedUuids = new Set()
    if (this.api?.hap?.uuid?.generate) {
      expectedUuids.add(this.api.hap.uuid.generate(`${deviceId}SWX`))
      const maxCh = Math.max(existingDevice?.channels || 4, 4)
      for (let i = 0; i <= maxCh; i += 1) {
        expectedUuids.add(this.api.hap.uuid.generate(`${deviceId}SW${i}`))
      }
    }

    const toUnregister = []
    for (const [uuid, acc] of this.cached.entries()) {
      const ctxId = acc?.context?.deviceId || acc?.context?.eweDeviceId
      if (ctxId === deviceId || expectedUuids.has(uuid)) {
        toUnregister.push(acc)
        this.cached.delete(uuid)
      }
    }

    if (toUnregister.length > 0) {
      try {
        this.api?.unregisterPlatformAccessories?.(PLUGIN_NAME, PLATFORM_NAME, toUnregister)
      } catch (error) {
        this.log?.warn?.(`failed to unregister deleted device ${deviceId}: ${error.message}`)
      }
    }

    const prefix = `${deviceId}:`
    for (const key of [...this.live.keys()]) {
      if (key.startsWith(prefix)) this.live.delete(key)
    }
    for (const key of [...this.pendingInternal.keys()]) {
      if (key.startsWith(prefix)) this.pendingInternal.delete(key)
    }
    for (const [key, timer] of [...this.autoOffTimers.entries()]) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer)
        this.autoOffTimers.delete(key)
      }
    }
    for (const key of [...this.lanFailCounts.keys()]) {
      if (key.startsWith(prefix)) this.lanFailCounts.delete(key)
    }
    for (const key of [...this.lanBackoffUntil.keys()]) {
      if (key.startsWith(prefix)) this.lanBackoffUntil.delete(key)
    }

    clearTimeout(this.alwaysOnTimers.get(deviceId))
    this.alwaysOnTimers.delete(deviceId)
    this.alwaysOnLastAttempt.delete(deviceId)
    this.lanProbeMisses.delete(deviceId)
    this.lastLanSeenAt.delete(deviceId)
    this.commandFailCounts.delete(deviceId)
    this.autoOffStalled.delete(deviceId)
    this.motionStates.delete(deviceId)
    this.lan?.forget?.(deviceId)
    this.cancelOfflineConfirm(deviceId)

    const prevLen = this.devices.length
    this.devices = this.devices.filter((item) => item.deviceId !== deviceId)
    const removed = prevLen !== this.devices.length || toUnregister.length > 0

    if (removed) {
      const displayName = existingDevice?.name || toUnregister[0]?.displayName || deviceId
      this.log?.info?.(`Removed device deleted from eWeLink account: ${displayName} (${deviceId})`)
      this.history.record({
        ts: this.nowMs(),
        deviceId,
        deviceName: displayName,
        outlet: 'status',
        channelName: displayName,
        state: 'removed',
        direction: 'external',
        source: 'cloud_deleted',
        transport: 'cloud',
        actor: 'eWeLink Account Sync',
        remoteIp: existingDevice?.ip || null,
        ok: true,
        detail: 'Auto-removed after deletion from eWeLink account',
      })
    }
    return removed
  }

  configureAccessory(accessory) {
    let changed = false
    const cleanDisplay = sanitizeHapName(accessory.displayName, 'Switch')
    if (accessory.displayName !== cleanDisplay) {
      accessory.displayName = cleanDisplay
      if (accessory._associatedHAPAccessory) {
        accessory._associatedHAPAccessory.displayName = cleanDisplay
      }
      changed = true
    }
    if (Array.isArray(accessory.services)) {
      for (const svc of accessory.services) {
        if (typeof svc.displayName === 'string' && svc.displayName) {
          const cleanSvc = sanitizeHapName(svc.displayName, cleanDisplay)
          if (svc.displayName !== cleanSvc) {
            svc.displayName = cleanSvc
            changed = true
          }
        }
        if (Array.isArray(svc.characteristics)) {
          for (const ch of svc.characteristics) {
            if ((ch.displayName === 'Name' || ch.displayName === 'Configured Name') && typeof ch.value === 'string') {
              const cleanVal = sanitizeHapName(ch.value, cleanDisplay)
              if (ch.value !== cleanVal) {
                ch.value = cleanVal
                changed = true
              }
            }
          }
        }
      }
    }
    this.cached.set(accessory.UUID, accessory)
    if (changed) {
      this.healedAccessories = this.healedAccessories || []
      this.healedAccessories.push(accessory)
    }
  }

  async boot() {
    const storagePath = this.storagePath()
    this.pairedPermissions = loadHapPairedPermissions(storagePath, this.config?._bridge?.username)
    this.devices = loadDevices(this.config, {
      storagePath,
      registryPath: this.runtime.registryPath,
      cachePath: this.runtime.cachePath,
    })
    this.history.path = this.historyFilePath()
    this.history.init({
      backfillLogPath: this.runtime.backfillLogPath !== undefined
        ? this.runtime.backfillLogPath
        : (storagePath ? join(storagePath, 'homebridge.log') : null),
      devices: this.devices,
    })

    this.adopting = this.cached.size > 0
    this.log(`local registry has ${this.devices.length} devices`)
    for (const device of this.devices) this.publish(device)
    if (this.healedAccessories?.length) {
      this.api.updatePlatformAccessories?.(this.healedAccessories)
      this.healedAccessories = []
    }

    const env = readLicenseEnvelope(this.licenseFilePath())
    this.license = env.grant
    this.licenseEnvState = env.state
    this.bridgeId()
    this.highWaterMs = Math.max(env.highWaterMs || 0, this.diskHighWaterMs(), Date.now())
    this.savedHighWaterMs = env.highWaterMs || 0

    const configuredLanMs = Number(this.config.lanTimeoutMs)
    const lanTimeoutMs = Math.min(Math.max(configuredLanMs || 1500, 500), SET_BUDGET_MS - 100)

    this.lan = new LanControl({
      timeoutMs: lanTimeoutMs,
      requireCapability: true,
      log: (line) => this.log.info(line),
      onUpdate: (deviceId, params, meta) => this.apply(deviceId, params, meta),
    })
    for (const device of this.devices) this.lan.remember(device)

    if (this.runtime.monitor === false) {
      this.saveSoon()
      return
    }

    // Floor for every auto-off timer armed during boot, set BEFORE the LAN monitor starts:
    // an mDNS apply() during startup would otherwise arm an overdue deadline at the 250ms floor.
    const graceMs = this.runtime.autoOffBootGraceMs !== undefined
      ? Math.max(Number(this.runtime.autoOffBootGraceMs) || 0, 0)
      : AUTO_OFF_BOOT_GRACE_MS
    this.autoOffNotBeforeMs = this.nowMs() + graceMs

    // A LAN monitor that fails to bind (port in use, no multicast route) must never keep the
    // cloud from starting: the cloud path is exactly what saves the user in that case.
    let lanUp = false
    try {
      await this.lan.startMonitor()
      lanUp = true
      this.log('LAN monitor up')
    } catch (error) {
      this.log.warn(`LAN monitor failed to start, continuing with Cloud only: ${error?.message || error}`)
    }

    // Overdue auto-off deadlines (and always-on restores) must not fire before the cloud
    // object exists and LAN discovery has had a moment: they run after both are started.
    const settleBootAutomations = () => {
      for (const device of this.devices) {
        if (this.isAlwaysOn(device) && this.isDeviceReachable(device) && this.isDeviceCurrentlyOff(device)) {
          this.scheduleAlwaysOnRestore(device, 'boot check')
        }
        this.syncAllAutoOffTimers(device)
      }
      if (lanUp && this.config.autoDiscoverIps !== false) {
        void this.lan.sweepMissing().catch(() => {})
      }
    }

    this.lanHealthTimer = setInterval(() => {
      void this.checkLanHealth().catch(() => {})
    }, LAN_HEALTH_INTERVAL_MS)
    this.lanHealthTimer.unref?.()

    const controlPath = this.cloudControlFilePath()
    // Baseline the mtime BEFORE reading: a UI write landing in between is then seen by the
    // first poll instead of being swallowed.
    if (controlPath) {
      try {
        this.lastCloudControlMtime = statSync(controlPath).mtimeMs
      } catch {
        this.lastCloudControlMtime = 0
      }
    }
    const initialControl = controlPath ? readCloudControl(controlPath) : normalizeCloudControl(null)
    const nowBoot = this.nowMs()
    const startPaused = initialControl.paused === true && (!initialControl.pauseUntil || initialControl.pauseUntil > nowBoot)
    if (initialControl.paused === true && !startPaused && controlPath) {
      try {
        writeCloudControl(controlPath, { paused: false, pausedAt: null, pauseUntil: null, reason: null, updatedAt: nowBoot })
      } catch { /* ignore */ }
    }
    this.cloudPauseUntil = startPaused ? (initialControl.pauseUntil || null) : null
    this.lastResumeRequestedAt = Number(initialControl.resumeRequestedAt) || 0

    this.cloud = new CloudLink({
      username: this.config.username,
      password: this.config.password,
      countryCode: this.config.countryCode,
      httpHost: this.config.httpHost,
      requireCapability: true,
      autoReconnect: this.effectiveCloudAutoReconnect(initialControl),
      paused: startPaused,
      log: (line) => this.log.warn(line),
      onDevices: (list, meta) => this.mergeCloud(list, meta),
      onUpdate: (deviceId, params, meta) => this.apply(deviceId, params, meta),
      onStateChange: (status) => this.persistCloudRuntimeState(status),
    })
    // Cloud is never awaited as a condition of publishing. A dead internet
    // rejects inside start() and the LAN switches stay registered.
    void this.cloud.start().then((up) => {
      if (up) this.refreshLicenseAfterCloudUp()
    })
    settleBootAutomations()
    this.cloudSyncTimer = setInterval(() => {
      if (!this.stopped && this.cloud?.up && !this.cloud?.paused) {
        void this.cloud.fetchDevices().catch(() => {})
      }
    }, CLOUD_DEVICE_SYNC_INTERVAL_MS)
    this.cloudSyncTimer.unref?.()

    this.cloudControlTimer = setInterval(() => {
      this.pollCloudControl()
    }, CLOUD_CONTROL_POLL_MS)
    this.cloudControlTimer.unref?.()

    if (Array.isArray(this.config.frigateMotionRules) && this.config.frigateMotionRules.length > 0) {
      this.frigateMotion = new FrigateMotionController({
        rules: this.config.frigateMotionRules,
        frigateUrl: this.config.frigateUrl,
        internalKey: this.config.frigateInternalKey,
        log: (line) => this.log.info(line),
        now: () => this.nowMs(),
        loadDeadlines: () => {
          const path = this.motionDeadlinesFilePath()
          return path ? loadMotionDeadlines(path) : {}
        },
        saveDeadlines: (map, meta) => {
          const path = this.motionDeadlinesFilePath()
          if (path) saveMotionDeadlines(path, map, meta)
        },
        isRuleOn: (rule) => this.resolveMotionTargets(rule.devices).some((t) => this.outletBooleanState(t.device, t.outlet, false)),
        onTrigger: async (rule, meta) => {
          const targets = this.resolveMotionTargets(rule.devices)
          await Promise.all(targets.map(async ({ device, outlet }) => {
            if (this.outletBooleanState(device, outlet, false)) return
            try {
              await this.command(device, outlet, true, {
                direction: 'internal',
                source: 'frigate_motion',
                actor: `Frigate Motion (${meta.camera})`,
                remoteIp: null,
                pairingId: null,
                pairingRole: null,
              })
              this.setChar(`${device.deviceId}:${outlet}`, true)
            } catch (err) {
              this.log?.warn?.(`Frigate motion ON failed for ${device.name}: ${err?.message || err}`)
            }
          }))
        },
        onExpire: async (rule, meta) => {
          const targets = this.resolveMotionTargets(rule.devices)
          await Promise.all(targets.map(async ({ device, outlet }) => {
            if (!this.outletBooleanState(device, outlet, false)) return
            try {
              await this.command(device, outlet, false, {
                direction: 'internal',
                source: 'frigate_motion',
                actor: `Frigate Motion Auto-Off (${meta.camera})`,
                remoteIp: null,
                pairingId: null,
                pairingRole: null,
              })
              this.setChar(`${device.deviceId}:${outlet}`, false)
            } catch (err) {
              this.log?.warn?.(`Frigate motion OFF failed for ${device.name}: ${err?.message || err}`)
            }
          }))
        },
      })
      this.frigateMotion.start()
      // A light that is already ON after a restart has no in-memory timer: re-arm it from the
      // persisted deadline (or a full timeout). Overdue ones wait for the same boot grace as auto-off.
      this.frigateMotion.reconcile(
        (rule) => this.resolveMotionTargets(rule.devices).some((t) => this.outletBooleanState(t.device, t.outlet, false)),
        { notBeforeMs: this.autoOffNotBeforeMs },
      )
    }

    // Non-blocking Ed25519 v3 license refresh & bridge heartbeat.
    if (this.config.licenseKey) {
      void this.refreshLicense().catch(() => {})
      this.licenseTimer = setInterval(() => {
        void this.refreshLicense().catch(() => {})
      }, LICENSE_SYNC_INTERVAL_MS)
      this.licenseTimer.unref?.()
    } else {
      this.log.warn(`eWeLink Reach: licenseKey is missing in config.json. Subscribe ($4/mo) at ${DEFAULT_CHECKOUT_URL}`)
    }

    this.saveSoon()
  }

  async checkLanHealth() {
    if (this.stopped || !this.lan?.probeReachable) return
    const now = this.nowMs()
    const cloudUp = Boolean(this.cloud?.up)
    for (const device of this.devices) {
      if (this.stopped) return
      if (kindOf(device.uiid) === 'motion') continue
      if (!device.ip) continue
      // Never hammer healthy switches on TCP port 8081 when CoolKit Cloud WS
      // already confirms the device is online, or when passive mDNS traffic was
      // heard recently: frequent raw TCP connects exhaust BL602 LwIP sockets.
      if (device.online !== false) {
        if (cloudUp && device.cloudOnline === true) continue
        const lastLanMs = this.lastLanSeenAt.get(device.deviceId) || 0
        if (lastLanMs > 0 && now - lastLanMs < LAN_SILENT_MAX_MS) continue
      }
      const reachable = await this.lan.probeReachable(device.deviceId, 650)
      if (reachable) {
        this.lanProbeMisses.delete(device.deviceId)
        this.lastLanSeenAt.set(device.deviceId, this.nowMs())
        device.lanOnline = true
        this.setDeviceOnline(device, true, {
          source: 'lan_health',
          transport: 'lan',
          detail: `LAN ${device.ip}`,
        })
      } else {
        const misses = (this.lanProbeMisses.get(device.deviceId) || 0) + 1
        this.lanProbeMisses.set(device.deviceId, misses)
        if (misses >= LAN_OFFLINE_AFTER_MISSES) {
          device.lanOnline = false
          if (this.config?.autoDiscoverIps !== false) {
            this.lan.reprobeDevice?.(device.deviceId, { allowSubnetSweep: true })
          }
          const cloudKeepsAlive = Boolean(this.cloud?.up) && device.cloudOnline === true
          if (!cloudKeepsAlive) {
            this.setDeviceOnline(device, false, {
              source: 'lan_health',
              transport: 'lan',
              detail: `LAN ${device.ip} port 8081 unreachable`,
            })
          }
        }
      }
    }
  }

  // One refresh at a time; the 6h timer, the cloud-up hook and a rejected command can all ask.
  refreshLicense() {
    if (this.licenseRefreshInFlight) return this.licenseRefreshInFlight
    const run = this.refreshLicenseOnce().finally(() => {
      this.lastLicenseRefreshDoneAt = Date.now()
      if (this.licenseRefreshInFlight === run) this.licenseRefreshInFlight = null
    })
    this.licenseRefreshInFlight = run
    return run
  }

  // Cloud came up: boot already refreshed a moment ago, so skip a second request
  // (two bare 403s seconds apart must never look like "two consecutive answers").
  refreshLicenseAfterCloudUp() {
    if (this.stopped || !this.config?.licenseKey) return false
    if (Date.now() - this.lastLicenseRefreshDoneAt < LICENSE_CLOUD_UP_REFRESH_SKIP_MS) return false
    void this.refreshLicense().catch(() => {})
    return true
  }

  // A command was refused for lack of a valid grant: ask the server now instead of
  // waiting up to 6h for the timer, but never more than once per cooldown.
  requestLicenseRefreshSoon() {
    if (this.stopped || !isValidLicenseKeyFormat(this.config?.licenseKey)) return false
    const ts = Date.now()
    if (this.licenseRefreshInFlight || ts - this.lastLicenseRefreshRequestAt < LICENSE_REFRESH_REQUEST_COOLDOWN_MS) {
      return false
    }
    this.lastLicenseRefreshRequestAt = ts
    void this.refreshLicense().catch(() => {})
    return true
  }

  // After a successful online check the persisted clock floor is reset to the grant's
  // issuedAt, never max(old, now): a past forward clock jump would otherwise keep every
  // command refused until the wall clock caught up. Only the Ed25519-SIGNED issuedAt may
  // lower it; the unsigned `serverTime` field of the JSON response is never trusted.
  trustedHighWaterMs(result) {
    const issuedMs = Date.parse(result?.grant?.issuedAt || '')
    return Number.isFinite(issuedMs) && issuedMs > 0 ? issuedMs : null
  }

  async refreshLicenseOnce() {
    const licenseKey = this.config?.licenseKey
    if (!isValidLicenseKeyFormat(licenseKey)) {
      this.license = null
      purgeLicenseEnvelope(this.licenseFilePath(), this.highWaterMs)
      return false
    }
    const pinnedIps = this.devices.filter((d) => Boolean(d.ip)).length
    const result = await syncLicense({
      licenseKey,
      bridgeId: this.bridgeId(),
      bridgeName: this.config?.name || hostname(),
      username: this.config?._bridge?.username || '',
      version: PLUGIN_VERSION,
      lanUp: Boolean(this.lan?.mdns),
      cloudUp: Boolean(this.cloud?.up),
      deviceCount: this.devices.length,
      pinnedIps,
      apiUrl: this.runtime.licenseApiUrl,
      publicKeyPem: this.runtime.publicKeyPem,
      fetchImpl: this.runtime.fetchImpl,
    })
    if (result.ok && result.grant) {
      this.licenseAuthRejects = 0
      this.licenseFirstRejectAt = 0
      this.license = result.grant
      this.bridgeId() // a grant bound to one of the candidates may now freeze the id
      const trusted = this.trustedHighWaterMs(result)
      if (trusted !== null) {
        const lowered = trusted < this.highWaterMs
        this.highWaterMs = trusted
        // authorizeCommand also floors on the registry file mtime: rewrite it with the
        // (correct) current clock so a mtime stamped during the jump stops counting.
        if (lowered) this.saveSoon()
      }
      this.savedHighWaterMs = this.highWaterMs
      try {
        saveLicenseEnvelope(this.licenseFilePath(), result.grant, this.highWaterMs)
      } catch (error) {
        this.log.warn(`license cache not saved: ${error.message}`)
      }
      this.log.info(
        result.grant.lifetime
          ? 'eWeLink Reach license verified (Lifetime, Ed25519 v3 offline grant cached)'
          : `eWeLink Reach license verified (paid until ${String(result.grant.paidUntil || '').slice(0, 10)})`,
      )
      return true
    }
    // The server's own JSON verdict (`revoked: true`, or ok + active:false) purges at once.
    // A bare 401/403 (proxy, Cloudflare, captive portal) keeps the offline lease and purges
    // only when it repeats at least 30 minutes after the first counted one (a rejection
    // closer than that is ignored: neither counted nor resetting). Anything else resets.
    let purge = result.revoked === true
    if (!purge && result.authRejected === true) {
      const nowTs = this.nowMs()
      if (this.licenseAuthRejects === 0) {
        this.licenseAuthRejects = 1
        this.licenseFirstRejectAt = nowTs
      } else if (nowTs - this.licenseFirstRejectAt >= LICENSE_AUTH_REJECT_MIN_GAP_MS) {
        this.licenseAuthRejects += 1
        purge = this.licenseAuthRejects >= LICENSE_AUTH_REJECT_PURGE_AFTER
      }
    } else {
      this.licenseAuthRejects = 0
      this.licenseFirstRejectAt = 0
    }
    if (purge) {
      this.licenseAuthRejects = 0
      this.licenseFirstRejectAt = 0
      this.license = null
      this.highWaterMs = Math.max(this.highWaterMs, Date.now())
      purgeLicenseEnvelope(this.licenseFilePath(), this.highWaterMs)
      this.log.warn(
        `eWeLink Reach subscription inactive (${result.reason}). Cached grant cleared. Renew at ${result.checkoutUrl || DEFAULT_CHECKOUT_URL}`,
      )
      return false
    }
    this.log.warn(`eWeLink Reach license sync deferred (${result.reason}); using valid offline lease.`)
    return false
  }

  publish(device) {
    const kind = kindOf(device.uiid)
    if (kind === 'hub') return
    if (kind === 'multi') {
      const count = Math.max(device.channels || 1, 1)
      for (let index = 0; index <= count; index += 1) {
        const name = index === 0
          ? device.name
          : (device.names?.[String(index)] || `${device.name} ${index}`)
        this.bindSwitch(device, `${device.deviceId}SW${index}`, name, index === 0 ? 'all' : index - 1)
      }
      return
    }
    if (kind === 'motion') {
      this.bindMotion(device)
      return
    }
    this.bindSwitch(device, `${device.deviceId}SWX`, device.name, kind === 'single' ? 'single' : 0)
  }

  outletBooleanState(device, outlet, fallback = false) {
    if (!device || !Array.isArray(device.outlets)) return Boolean(fallback)
    if (outlet === 'all') {
      const count = Math.max(device.channels || 1, 1)
      for (let i = 0; i < count; i += 1) {
        if (device.outlets[i] === 'on') return true
      }
      return device.outlets.length > 0 ? false : Boolean(fallback)
    }
    const idx = outlet === 'single' ? 0 : Number(outlet)
    if (device.outlets[idx] === 'on') return true
    if (device.outlets[idx] === 'off') return false
    return Boolean(fallback)
  }

  isLightDevice(device) {
    return Number(device?.iconType) === 3
  }

  bindSwitch(device, seed, name, outlet) {
    const cleanName = sanitizeHapName(name, device.deviceId)
    const uuid = this.api.hap.uuid.generate(seed)
    const existingAcc = this.cached.get(uuid)
    const LightbulbService = this.api.hap.Service.Lightbulb
    const SwitchService = this.api.hap.Service.Switch
    let serviceType = SwitchService
    let category = this.api.hap.Categories.SWITCH
    if (existingAcc) {
      if (LightbulbService && existingAcc.getService?.(LightbulbService)) {
        serviceType = LightbulbService
        category = this.api.hap.Categories.LIGHTBULB ?? this.api.hap.Categories.SWITCH
      }
    } else if (this.isLightDevice(device) && LightbulbService) {
      serviceType = LightbulbService
      category = this.api.hap.Categories.LIGHTBULB ?? this.api.hap.Categories.SWITCH
    }
    const accessory = this.accessory(device, seed, cleanName, category, serviceType)
    if (!accessory) return
    accessory.context.deviceId = device.deviceId
    accessory.context.outlet = outlet
    const service = accessory.getService(serviceType)
      || accessory.addService(serviceType, cleanName)
    const characteristic = service.getCharacteristic(this.api.hap.Characteristic.On)
    const deviceId = device.deviceId

    if (!this.isDeviceReachable(device)) {
      characteristic.updateValue?.(this.communicationFailure())
    } else {
      const initial = this.isAlwaysOn(device)
        ? true
        : this.outletBooleanState(device, outlet, characteristic.value)
      characteristic.updateValue?.(initial)
    }

    characteristic.onGet?.(() => {
      const liveDevice = this.deviceById(deviceId) || device
      if (!this.isDeviceReachable(liveDevice)) {
        throw this.communicationFailure()
      }
      return Boolean(characteristic.value)
    })

    characteristic.onSet(async (value, _context, connection) => {
      const liveDevice = this.deviceById(deviceId) || device
      const actorInfo = describeHapActor(connection, this.pairedPermissions, this.config?.clientNames)
      if (!value && this.isAlwaysOn(liveDevice)) {
        const channelName = this.channelLabelFor(liveDevice, outlet)
        this.log.info(`${channelName} is locked Always-On; keeping ON [${actorInfo.actor}]`)
        this.history.record({
          ts: this.nowMs(),
          deviceId: liveDevice.deviceId,
          deviceName: liveDevice.name,
          outlet,
          channelName,
          state: 'on',
          direction: 'internal',
          source: 'always_on_guard',
          transport: 'lan',
          actor: actorInfo.actor,
          remoteIp: actorInfo.remoteIp,
          pairingId: actorInfo.pairingId,
          pairingRole: actorInfo.pairingRole,
          ok: true,
          detail: 'Always-On prevented OFF from Apple Home',
        })
        setTimeout(() => characteristic.updateValue?.(true), 120).unref?.()
        try {
          await this.command(liveDevice, outlet, true, { ...actorInfo, silentHistory: true })
        } catch {
          // Keep HomeKit tile ON and retry on next status event
        }
        return
      }
      await this.command(liveDevice, outlet, Boolean(value), actorInfo)
    })
    this.live.set(`${device.deviceId}:${outlet}`, characteristic)
  }

  bindMotion(device) {
    const cleanName = sanitizeHapName(device.name, device.deviceId)
    const accessory = this.accessory(
      device,
      `${device.deviceId}SWX`,
      cleanName,
      this.api.hap.Categories.SENSOR,
      this.api.hap.Service.MotionSensor,
    )
    if (!accessory) return
    accessory.context.deviceId = device.deviceId
    const service = accessory.getService(this.api.hap.Service.MotionSensor)
      || accessory.addService(this.api.hap.Service.MotionSensor, cleanName)
    const characteristic = service.getCharacteristic(this.api.hap.Characteristic.MotionDetected)
    const deviceId = device.deviceId
    if (!this.isDeviceReachable(device)) {
      characteristic.updateValue?.(this.communicationFailure())
    } else {
      characteristic.updateValue?.(Boolean(characteristic.value))
    }
    characteristic.onGet?.(() => {
      const liveDevice = this.deviceById(deviceId) || device
      if (!this.isDeviceReachable(liveDevice)) {
        throw this.communicationFailure()
      }
      return Boolean(characteristic.value)
    })
    this.live.set(`${device.deviceId}:motion`, characteristic)
  }

  accessory(device, seed, name, category, primaryServiceType = null) {
    const uuid = this.api.hap.uuid.generate(seed)
    let accessory = this.cached.get(uuid)
    const cleanName = sanitizeHapName(name, device.deviceId)
    let isNew = false
    let needsUpdate = false

    if (!accessory) {
      // Never auto-register non-switch cloud hubs (e.g. ZBBridge-P uiid 66/168)
      // into Apple Home. Newly paired switches and motion sensors register cleanly.
      if (kindOf(device.uiid) === 'hub') return null
      accessory = new this.api.platformAccessory(cleanName, uuid, category)
      accessory.context.deviceId = device.deviceId
      isNew = true
    }

    const info = accessory.getService?.(this.api.hap.Service.AccessoryInformation)
    if (info) {
      info.setCharacteristic(this.api.hap.Characteristic.Manufacturer, 'eWeLink')
      info.setCharacteristic(this.api.hap.Characteristic.Model, device.model || String(device.uiid))
      if (this.api.hap.Characteristic.SerialNumber && (isNew || !accessory.context?.eweDeviceId)) {
        info.setCharacteristic(this.api.hap.Characteristic.SerialNumber, String(seed))
      }
      if (device.firmware) {
        info.setCharacteristic(this.api.hap.Characteristic.FirmwareRevision, String(device.firmware))
      }
    }

    if (primaryServiceType && typeof accessory.addService === 'function' && !accessory.getService?.(primaryServiceType)) {
      accessory.addService(primaryServiceType, cleanName)
      if (!isNew) needsUpdate = true
    }

    if (isNew) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
      this.cached.set(uuid, accessory)
      this.log?.info?.(`Registered new HomeKit accessory: ${cleanName} (${device.deviceId})`)
    } else if (needsUpdate) {
      this.api.updatePlatformAccessories?.([accessory])
    }
    return accessory
  }

  communicationFailure() {
    const hap = this.api.hap
    return new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  withinBudget(work, deadline, label = 'timeout', onAbort = null) {
    const left = deadline - Date.now()
    if (left <= 0) {
      onAbort?.()
      return Promise.reject(Object.assign(this.communicationFailure(), { budgetReason: label }))
    }
    let timer
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => {
        onAbort?.()
        reject(Object.assign(this.communicationFailure(), { budgetReason: label }))
      }, left)
    })
    return Promise.race([
      Promise.resolve().then(work),
      limit,
    ]).finally(() => clearTimeout(timer))
  }

  mintCommandCapability(deviceId, now = new Date()) {
    const licenseKey = this.config?.licenseKey
    if (!isValidLicenseKeyFormat(licenseKey)) return null

    const env = this.license !== undefined
      ? { grant: this.license, highWaterMs: this.highWaterMs }
      : readLicenseEnvelope(this.licenseFilePath())

    const nowMs = now instanceof Date ? now.getTime() : Number(now)
    if (Number.isFinite(nowMs) && nowMs > this.highWaterMs) {
      this.highWaterMs = nowMs
      if (env.grant && nowMs - this.savedHighWaterMs > HIGH_WATER_PERSIST_MS) {
        this.savedHighWaterMs = nowMs
        try { saveLicenseEnvelope(this.licenseFilePath(), env.grant, nowMs) } catch { /* ignore */ }
      }
    }

    const candidates = this.candidateBridgeIds()
    const expectedBridgeId = env.grant?.bridgeId && candidates.includes(env.grant.bridgeId)
      ? env.grant.bridgeId
      : this.bridgeId()

    return authorizeCommand(env.grant, deviceId, now, {
      highWaterMs: Math.max(env.highWaterMs || 0, this.highWaterMs),
      diskMtimeMs: this.diskHighWaterMs(),
      publicKeyPem: this.runtime.publicKeyPem,
      expectedBridgeId,
      expectedKeyHash: keyHashOf(licenseKey),
    })
  }

  recordLocalState(device, outlet, on) {
    if (!device) return
    device.outlets = Array.isArray(device.outlets) ? device.outlets : []
    const str = on ? 'on' : 'off'
    if (outlet === 'all') {
      const count = Math.max(device.channels || 1, 1)
      for (let i = 0; i < count; i += 1) {
        device.outlets[i] = str
        this.setChar(`${device.deviceId}:${i}`, Boolean(on))
        this.syncAutoOffForOutlet(device, i, Boolean(on))
      }
      this.setChar(`${device.deviceId}:all`, Boolean(on))
      this.lan?.remember?.(device)
      this.saveSoon()
      return
    }
    const idx = outlet === 'single' ? 0 : Number(outlet)
    if (Number.isInteger(idx) && idx >= 0) {
      device.outlets[idx] = str
      this.syncAutoOffForOutlet(device, idx, Boolean(on))
    }
    this.setChar(`${device.deviceId}:${outlet}`, Boolean(on))
    if (outlet === 'single') this.setChar(`${device.deviceId}:0`, Boolean(on))
    if (kindOf(device.uiid) === 'multi') {
      this.setChar(`${device.deviceId}:all`, this.outletBooleanState(device, 'all', false))
    }
    this.lan?.remember?.(device)
    this.saveSoon()
  }

  async command(targetDevice, outlet, on, origin = null) {
    const device = this.deviceById(targetDevice?.deviceId) || targetDevice
    const actorInfo = origin || {
      direction: 'internal',
      source: 'apple_home',
      actor: 'Apple Home',
      remoteIp: null,
      pairingId: null,
      pairingRole: null,
    }
    const channelName = this.channelLabelFor(device, outlet)
    const desiredState = on ? 'on' : 'off'

    const now = this.now ? this.now() : new Date()
    const capability = this.mintCommandCapability(device.deviceId, now)
    if (!capability) {
      const ts = Date.now()
      if (ts - this.lastLicenseWarnAt > LICENSE_WARN_INTERVAL_MS) {
        this.lastLicenseWarnAt = ts
        this.log.warn(`eWeLink Reach active subscription required. Subscribe ($4/mo) at ${DEFAULT_CHECKOUT_URL}`)
      }
      this.requestLicenseRefreshSoon()
      throw this.communicationFailure()
    }

    const isManualInternal = actorInfo.source !== 'frigate_motion'
      && actorInfo.source !== 'auto_off'
      && actorInfo.source !== 'always_on'
      && actorInfo.source !== 'always_on_guard'

    this.markInternalIntent(device, outlet, Boolean(on))
    if (!on && isManualInternal) {
      this.frigateMotion?.noteManualOff((rule) => this.ruleTouchesOutlet(rule, device, outlet), actorInfo.source || 'apple_home')
    }

    const totalDeadline = Date.now() + SET_BUDGET_MS
    const cloudAvailable = Boolean(this.cloud?.up)
    const lanBudgetMs = cloudAvailable
      ? Math.min(Number(this.config?.lanTimeoutMs) || LAN_WITH_CLOUD_MAX_MS, LAN_WITH_CLOUD_MAX_MS)
      : (SET_BUDGET_MS - 50)
    const lanDeadline = Math.min(Date.now() + lanBudgetMs, totalDeadline)
    const hasKnownLan = this.lan?.hasAddress ? this.lan.hasAddress(device.deviceId) : true
    const ipKey = `${device.deviceId}:${device.ip || ''}`
    const lanCoolingDown = cloudAvailable && (this.lanBackoffUntil.get(ipKey) || 0) > Date.now()

    const lanAbort = new AbortController()
    const sendLan = () => {
      if (outlet === 'all') return this.lan.sendAll(device.deviceId, on, capability, { signal: lanAbort.signal })
      if (outlet === 'single') return this.lan.sendSwitch(device.deviceId, 0, on, capability, { signal: lanAbort.signal })
      return this.lan.sendSwitch(device.deviceId, outlet, on, capability, { signal: lanAbort.signal })
    }

    let lanError = null
    let lanFails = 0
    if (hasKnownLan && !lanCoolingDown) {
      try {
        await this.withinBudget(sendLan, lanDeadline, 'LAN timeout', () => lanAbort.abort())
        this.lanFailCounts.delete(ipKey)
        this.lanBackoffUntil.delete(ipKey)
        this.lanProbeMisses.delete(device.deviceId)
        this.lastLanSeenAt.set(device.deviceId, this.nowMs())
        device.lanOnline = true
        this.setDeviceOnline(device, true, { silentHistory: true, hasFreshState: true, detail: `LAN ${device.ip || ''}`.trim() })
        if (on && isManualInternal) {
          this.frigateMotion?.noteManualOn((rule) => this.ruleTouchesOutlet(rule, device, outlet))
        }
        this.recordLocalState(device, outlet, on)
        this.log.info(`${channelName} set ${desiredState} on LAN [${actorInfo.actor}]`)
        if (!actorInfo.silentHistory) {
          this.history.record({
            ts: this.nowMs(),
            deviceId: device.deviceId,
            deviceName: device.name,
            outlet,
            channelName,
            state: desiredState,
            direction: actorInfo.direction || 'internal',
            source: actorInfo.source || 'apple_home',
            transport: 'lan',
            actor: actorInfo.actor,
            remoteIp: actorInfo.remoteIp || null,
            pairingId: actorInfo.pairingId || null,
            pairingRole: actorInfo.pairingRole || null,
            ok: true,
            detail: device.ip ? `LAN (${device.ip})` : 'LAN',
          })
        }
        return
      } catch (err) {
        lanAbort.abort()
        lanError = err
        lanFails = (this.lanFailCounts.get(ipKey) || 0) + 1
        this.lanFailCounts.set(ipKey, lanFails)
        if (lanFails >= LAN_BACKOFF_AFTER_FAILS) {
          this.lanBackoffUntil.set(ipKey, Date.now() + LAN_BACKOFF_MS)
        }
      }
    }

    if (this.config?.autoDiscoverIps !== false && !lanCoolingDown) {
      this.lan?.reprobeDevice?.(device.deviceId, {
        allowSubnetSweep: !hasKnownLan || lanFails >= LAN_BACKOFF_AFTER_FAILS,
      })
    }
    const lanReason = lanCoolingDown
      ? 'AP-isolated LAN backoff'
      : (lanError?.budgetReason || lanError?.message || 'no LAN IP')
    if (!cloudAvailable) {
      this.clearInternalIntent(device, outlet)
      if (!on && isManualInternal) this.revertFailedManualOff(device, outlet)
      if (this.noteCommandFailure(device) >= COMMAND_OFFLINE_AFTER_FAILS) {
        device.lanOnline = false
        this.setDeviceOnline(device, false, {
          source: 'command_failed',
          transport: 'lan',
          detail: `LAN unreachable (${lanReason}) and cloud is down`,
        })
      } else if (this.isDeviceReachable(device)) {
        // First miss: the device stays reachable, so put the tile back on the last confirmed state.
        this.restoreDeviceOnlineInHap(device)
      }
      this.log.warn(`${channelName} unreachable on LAN (${lanReason}) and cloud is down [${actorInfo.actor}]`)
      if (!actorInfo.silentHistory) {
        this.history.record({
          ts: this.nowMs(),
          deviceId: device.deviceId,
          deviceName: device.name,
          outlet,
          channelName,
          state: desiredState,
          direction: actorInfo.direction || 'internal',
          source: actorInfo.source || 'apple_home',
          transport: 'none',
          actor: actorInfo.actor,
          remoteIp: actorInfo.remoteIp || null,
          pairingId: actorInfo.pairingId || null,
          pairingRole: actorInfo.pairingRole || null,
          ok: false,
          detail: `Failed — LAN: ${lanReason}, Cloud: down`,
        })
      }
      throw this.communicationFailure()
    }

    const value = desiredState
    const params = outlet === 'single'
      ? { switch: value }
      : {
          switches: outlet === 'all'
            ? Array.from({ length: device.channels || 1 }, (_, index) => ({ switch: value, outlet: index }))
            : [{ switch: value, outlet }],
        }
    const cloudPromise = Promise.resolve().then(() => this.cloud.updateDevice(device, params, capability))
    try {
      await this.withinBudget(() => cloudPromise, totalDeadline, 'cloud timeout')
    } catch (cloudError) {
      this.clearInternalIntent(device, outlet)
      if (!on && isManualInternal) this.revertFailedManualOff(device, outlet)
      const cloudReason = cloudError?.budgetReason || cloudError?.message || 'cloud timeout'
      if (cloudError?.budgetReason === 'cloud timeout') {
        void cloudPromise.then(() => {
          if (this.stopped) return
          device.cloudOnline = true
          this.setDeviceOnline(device, true, { silentHistory: true, hasFreshState: true, detail: 'Cloud (late ack)' })
          if (isManualInternal) {
            if (on) this.frigateMotion?.noteManualOn((rule) => this.ruleTouchesOutlet(rule, device, outlet))
            else this.frigateMotion?.noteManualOff((rule) => this.ruleTouchesOutlet(rule, device, outlet), actorInfo.source || 'apple_home')
          }
          this.recordLocalState(device, outlet, on)
          this.log.warn(`${channelName} settled ${desiredState} via late Cloud ack after HomeKit timeout [${actorInfo.actor}]`)
          if (!actorInfo.silentHistory) {
            this.history.record({
              ts: this.nowMs(),
              deviceId: device.deviceId,
              deviceName: device.name,
              outlet,
              channelName,
              state: desiredState,
              direction: actorInfo.direction || 'internal',
              source: actorInfo.source || 'apple_home',
              transport: 'cloud',
              actor: actorInfo.actor,
              remoteIp: actorInfo.remoteIp || null,
              pairingId: actorInfo.pairingId || null,
              pairingRole: actorInfo.pairingRole || null,
              ok: true,
              detail: 'Late Cloud ack after HomeKit 2.5s budget (state synced)',
            })
          }
        }).catch(() => {})
      } else {
        cloudPromise.catch(() => {})
      }
      const failures = this.noteCommandFailure(device)
      if (String(cloudReason).includes('503') && failures >= COMMAND_OFFLINE_AFTER_FAILS) {
        device.lanOnline = false
        device.cloudOnline = false
        this.setDeviceOnline(device, false, {
          source: 'command_failed',
          transport: 'none',
          detail: `LAN: ${lanReason}, Cloud: ${cloudReason}`,
        })
      } else {
        // Reconcile HAP characteristic value back to the last confirmed relay state
        // and request an authoritative refresh so Homebridge never displays OFF while
        // the physical light is still ON (or vice versa) after a transient timeout.
        setTimeout(() => {
          if (!this.stopped && this.isDeviceReachable(device)) {
            this.restoreDeviceOnlineInHap(device)
          }
        }, 60).unref?.()
        this.requestLiveDeviceRefresh(device)
      }
      this.log.warn(`${channelName} command failed (LAN: ${lanReason}, Cloud: ${cloudReason}) [${actorInfo.actor}]`)
      if (!actorInfo.silentHistory) {
        this.history.record({
          ts: this.nowMs(),
          deviceId: device.deviceId,
          deviceName: device.name,
          outlet,
          channelName,
          state: desiredState,
          direction: actorInfo.direction || 'internal',
          source: actorInfo.source || 'apple_home',
          transport: 'none',
          actor: actorInfo.actor,
          remoteIp: actorInfo.remoteIp || null,
          pairingId: actorInfo.pairingId || null,
          pairingRole: actorInfo.pairingRole || null,
          ok: false,
          detail: `Failed — LAN: ${lanReason}, Cloud: ${cloudReason}`,
        })
      }
      throw this.communicationFailure()
    }

    device.cloudOnline = true
    this.setDeviceOnline(device, true, { silentHistory: true, hasFreshState: true, detail: 'Cloud' })
    if (on && isManualInternal) {
      this.frigateMotion?.noteManualOn((rule) => this.ruleTouchesOutlet(rule, device, outlet))
    }
    this.recordLocalState(device, outlet, on)
    if (lanError) {
      this.log.warn(`${channelName} set ${desiredState} via Cloud fallback (LAN missed: ${lanReason}) [${actorInfo.actor}]`)
    } else {
      this.log.info(`${channelName} set ${desiredState} via Cloud [${actorInfo.actor}]`)
    }
    if (!actorInfo.silentHistory) {
      this.history.record({
        ts: this.nowMs(),
        deviceId: device.deviceId,
        deviceName: device.name,
        outlet,
        channelName,
        state: desiredState,
        direction: actorInfo.direction || 'internal',
        source: actorInfo.source || 'apple_home',
        transport: 'cloud',
        actor: actorInfo.actor,
        remoteIp: actorInfo.remoteIp || null,
        pairingId: actorInfo.pairingId || null,
        pairingRole: actorInfo.pairingRole || null,
        ok: true,
        detail: lanError ? `Cloud fallback (LAN: ${lanReason})` : 'Cloud',
      })
    }
  }

  recordExternalOutletChange(device, outletIdx, nextBool, meta = {}) {
    const nextState = nextBool ? 'on' : 'off'
    const prevState = device.outlets?.[outletIdx]
    device.outlets[outletIdx] = nextState

    if (this.hasMatchingInternalIntent(device.deviceId, outletIdx, nextBool, prevState !== undefined && prevState !== nextState)) {
      return false
    }
    if (meta.silentHistory) {
      return prevState !== nextState
    }

    const outletKey = kindOf(device.uiid) === 'single' ? 'single' : outletIdx
    if (prevState === nextState) {
      if (meta.transport === 'cloud' && (meta.userAgent === 'device' || meta.userAgent === 'app')) {
        this.history.enrichRecentExternal({
          deviceId: device.deviceId,
          outlet: outletKey,
          state: nextState,
          meta,
          switchIp: device.ip,
        })
      }
      return false
    }

    // Initial hydration when device.outlets was previously empty is not a user toggle.
    if (prevState === undefined) {
      return true
    }

    const ext = describeExternalActor(meta, device.ip)
    if (!nextBool && !this.isAlwaysOn(device)) {
      this.frigateMotion?.noteManualOff((rule) => this.ruleTouchesOutlet(rule, device, outletIdx), ext.source || 'external')
    } else if (nextBool) {
      this.frigateMotion?.noteManualOn((rule) => this.ruleTouchesOutlet(rule, device, outletIdx))
    }
    const channelName = this.channelLabelFor(device, outletKey)
    this.log.info(`${channelName} switched ${nextState} [External · ${ext.actor}]`)
    this.history.record({
      ts: this.nowMs(),
      deviceId: device.deviceId,
      deviceName: device.name,
      outlet: outletKey,
      channelName,
      state: nextState,
      direction: 'external',
      source: ext.source,
      transport: ext.transport,
      actor: ext.actor,
      remoteIp: ext.remoteIp || device.ip || null,
      ok: true,
      detail: ext.transport === 'lan'
        ? `External LAN (${ext.remoteIp || device.ip || 'local'})`
        : `External Cloud${meta.userAgent ? ` (${meta.userAgent})` : ''}`,
    })
    return true
  }

  apply(deviceId, params, meta = {}) {
    const device = this.deviceById(deviceId)
    if (!device || !params) return
    let dirty = false

    if (params.ip && params.ip !== device.ip) {
      device.ip = params.ip
      this.lan?.remember(device)
      dirty = true
    }

    const hasFreshRelayState = (params.switch !== undefined && params.switch !== '')
      || Array.isArray(params.switches)
      || params.motion !== undefined

    if (meta.transport === 'lan' || meta.transport === 'lan_discovery') {
      this.lanProbeMisses.delete(deviceId)
      this.lastLanSeenAt.set(deviceId, this.nowMs())
      device.lanOnline = true
      this.setDeviceOnline(device, true, {
        source: 'lan_mdns',
        transport: 'lan',
        detail: `LAN ${params.ip || device.ip || ''}`.trim(),
        silentHistory: Boolean(meta.silentHistory),
        hasFreshState: hasFreshRelayState,
      })
    }

    if (typeof params.online === 'boolean') {
      device.cloudOnline = params.online
      if (params.online === true) {
        this.setDeviceOnline(device, true, {
          source: 'cloud_sysmsg',
          transport: 'cloud',
          actor: 'eWeLink Cloud Online Event',
          detail: 'Device connected to Cloud',
          silentHistory: Boolean(meta.silentHistory),
          hasFreshState: hasFreshRelayState,
        })
      } else {
        // Cloud reported offline (e.g. unplugged or router WAN drop). Verify local LAN before marking No Response.
        if (!device.ip || !this.lan?.probeReachable) {
          device.lanOnline = false
          this.setDeviceOnline(device, false, {
            source: 'cloud_sysmsg',
            transport: 'cloud',
            actor: 'eWeLink Cloud Offline Event',
            detail: 'Device disconnected (offline on Cloud & no LAN IP)',
            silentHistory: Boolean(meta.silentHistory),
          })
        } else {
          this.verifyCloudOffline(device, {
            source: 'cloud_sysmsg',
            transport: 'none',
            actor: 'Device Disconnected',
            detail: `Offline on Cloud & LAN ${device.ip} unreachable`,
            silentHistory: Boolean(meta.silentHistory),
          })
        }
      }
    } else if (meta.transport === 'cloud' && !meta.silentHistory) {
      device.cloudOnline = true
      this.setDeviceOnline(device, true, {
        source: 'cloud_ws',
        transport: 'cloud',
        detail: 'Cloud update',
        hasFreshState: hasFreshRelayState,
      })
    }

    device.outlets = Array.isArray(device.outlets) ? device.outlets : []
    let sawOff = false
    const reachableNow = this.isDeviceReachable(device)

    if (params.switch !== undefined && params.switch !== '') {
      const value = params.switch === 'on' || params.switch === true
      if (this.recordExternalOutletChange(device, 0, value, meta)) dirty = true
      this.syncAutoOffForOutlet(device, 0, value)
      if (!value) sawOff = true
      if (reachableNow) {
        if (this.isAlwaysOn(device) && !value) {
          this.setChar(`${deviceId}:single`, true)
          this.setChar(`${deviceId}:0`, true)
        } else {
          this.setChar(`${deviceId}:single`, value)
          this.setChar(`${deviceId}:0`, value)
        }
      }
    }

    if (Array.isArray(params.switches)) {
      const kind = kindOf(device.uiid)
      for (const entry of params.switches) {
        if (!Number.isInteger(entry?.outlet)) continue
        if (kind !== 'multi' && entry.outlet > 0) continue
        if (entry.switch !== 'on' && entry.switch !== 'off') continue
        const value = entry.switch === 'on'
        if (this.recordExternalOutletChange(device, entry.outlet, value, meta)) dirty = true
        this.syncAutoOffForOutlet(device, entry.outlet, value)
        if (!value) sawOff = true
        if (reachableNow) {
          if (this.isAlwaysOn(device) && !value) {
            this.setChar(`${deviceId}:${entry.outlet}`, true)
          } else {
            this.setChar(`${deviceId}:${entry.outlet}`, value)
          }
        }
      }
      if (kind === 'multi' && reachableNow) {
        const anyOn = this.isAlwaysOn(device) ? true : this.outletBooleanState(device, 'all', false)
        this.setChar(`${deviceId}:all`, anyOn)
      }
    }

    if (params.motion !== undefined) {
      const detected = params.motion === 1
      const prevMotion = this.motionStates.get(deviceId)
      this.motionStates.set(deviceId, detected)
      if (reachableNow) {
        this.setChar(`${deviceId}:motion`, detected)
      }
      if (prevMotion !== undefined && prevMotion !== detected && !meta.silentHistory) {
        const stateStr = detected ? 'motion' : 'clear'
        this.log.info(`${device.name} ${detected ? 'motion detected' : 'motion cleared'} [External · Zigbee Sensor]`)
        this.history.record({
          ts: this.nowMs(),
          deviceId: device.deviceId,
          deviceName: device.name,
          outlet: 'motion',
          channelName: device.name,
          state: stateStr,
          direction: 'external',
          source: 'motion_sensor',
          transport: meta.transport || 'cloud',
          actor: 'Motion Sensor',
          remoteIp: device.ip || null,
          ok: true,
          detail: detected ? 'Motion detected' : 'Motion cleared',
        })
      }
    }

    if (hasFreshRelayState || dirty) {
      this.lan?.remember?.(device)
    }
    if (dirty) this.saveSoon()
    if (sawOff && this.isAlwaysOn(device) && reachableNow) {
      this.scheduleAlwaysOnRestore(device, 'external off event')
    }
  }

  setChar(key, value) {
    const characteristic = this.live.get(key)
    if (!characteristic) return
    const next = Boolean(value)
    if (typeof characteristic.value === 'boolean' && characteristic.value === next && !characteristic.statusCode) {
      return
    }
    characteristic.updateValue(next)
  }

  mergeCloud(list, meta = {}) {
    if (!Array.isArray(list)) return
    const byId = new Map(this.devices.map((device) => [device.deviceId, device]))
    for (const cloud of list) {
      const existing = byId.get(cloud.deviceid)
      const prevOutlets = Array.isArray(existing?.outlets) ? [...existing.outlets] : []
      const prevOnline = existing?.online
      const prevLanOnline = existing?.lanOnline
      const local = existing || {
        deviceId: cloud.deviceid,
        name: cloud.name,
        channels: 1,
        names: {},
        outlets: [],
      }
      const merged = mergeCloudDevice(local, cloud)
      let target = existing
      if (existing) {
        // Keep previous outlets so apply() updates characteristics cleanly
        Object.assign(existing, merged, { outlets: prevOutlets, online: prevOnline, lanOnline: prevLanOnline })
        this.lan?.remember(existing)
      } else {
        target = merged
        target.outlets = []
        byId.set(cloud.deviceid, target)
        this.lan?.remember(target)
        this.devices.push(target)
        this.publish(target)
      }

      if (cloud.online === false) {
        target.cloudOnline = false
        if (target.lanOnline === true) {
          this.setDeviceOnline(target, true, { silentHistory: true, bootSync: true, detail: `LAN ${target.ip}` })
        } else if (!target.ip || !this.lan?.probeReachable) {
          target.lanOnline = false
          this.setDeviceOnline(target, false, {
            source: 'cloud_sync',
            detail: 'Offline on eWeLink Cloud & no LAN IP',
            bootSync: prevOnline === undefined,
          })
        } else {
          this.verifyCloudOffline(target, {
            source: 'cloud_sync',
            detail: `Offline on eWeLink Cloud & LAN ${target.ip} unreachable`,
            bootSync: prevOnline === undefined,
          })
        }
      } else if (cloud.online === true) {
        target.cloudOnline = true
        this.setDeviceOnline(target, true, { silentHistory: true, bootSync: true, detail: 'Cloud' })
      }

      // An offline device's cloud params are the last state it reported before it vanished:
      // applying them would overwrite live LAN state and cancel auto-off deadlines.
      if (cloud.params && cloud.online !== false) {
        this.apply(cloud.deviceid, cloud.params, {
          transport: 'cloud',
          source: 'cloud_sync',
          silentHistory: true,
        })
      }
      this.lan?.remember?.(target)
      this.syncAllAutoOffTimers(target)
      if (this.isAlwaysOn(target) && this.isDeviceReachable(target) && this.isDeviceCurrentlyOff(target)) {
        this.scheduleAlwaysOnRestore(target, 'cloud state sync')
      }
    }

    // Automatically remove devices & cached accessories that the user deleted
    // from their eWeLink Cloud account (only on authoritative full-account syncs).
    const canPrune = meta?.authoritative === true
      && this.config?.syncDeletedDevices !== false
      && (list.length > 0 || this.config?.allowEmptyCloudPrune === true)
    if (canPrune) {
      const cloudIds = new Set(list.map((cloud) => cloud?.deviceid).filter(Boolean))
      const staleIds = new Set()
      for (const dev of this.devices) {
        if (dev?.deviceId && !cloudIds.has(dev.deviceId)) staleIds.add(dev.deviceId)
      }
      for (const acc of this.cached.values()) {
        const ctxId = acc?.context?.deviceId || acc?.context?.eweDeviceId
        if (ctxId && !cloudIds.has(ctxId)) staleIds.add(ctxId)
      }
      for (const staleId of staleIds) {
        this.removeDeletedDevice(staleId)
      }
    }

    this.saveSoon()
  }

  saveSoon() {
    if (this.stopped) return
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      if (this.stopped) return
      try {
        saveRegistry(this.registryFilePath(), this.devices)
      } catch (error) {
        this.log.warn(`registry not saved: ${error.message}`)
      }
    }, 1000)
    this.saveTimer.unref?.()
  }

  resolveMotionTargets(names = []) {
    const wanted = new Set((names || []).map((n) => String(n || '').trim().toLowerCase()).filter(Boolean))
    if (wanted.size === 0) return []
    const out = []
    for (const device of this.devices) {
      const kind = kindOf(device.uiid)
      if (kind === 'motion' || kind === 'hub') continue
      const devName = String(device.name || '').trim().toLowerCase()
      const devId = String(device.deviceId || '').trim().toLowerCase()
      if (wanted.has(devName) || wanted.has(devId)) {
        const outlet = kind === 'single' ? 'single' : (kind === 'multi' ? 'all' : 0)
        out.push({ device, outlet })
        continue
      }
      if (kind === 'multi' && device.names && typeof device.names === 'object') {
        for (const [chNum, chName] of Object.entries(device.names)) {
          if (wanted.has(String(chName || '').trim().toLowerCase())) {
            out.push({ device, outlet: Math.max(Number(chNum) - 1, 0) })
          }
        }
      }
    }
    return out
  }

  shutdown() {
    this.stopped = true
    this.frigateMotion?.stop?.()
    // Flush a pending registry save (auto-off deadlines, outlets) instead of dropping it.
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
      try {
        saveRegistry(this.registryFilePath(), this.devices)
      } catch (error) {
        this.log?.warn?.(`registry not saved on shutdown: ${error.message}`)
      }
    }
    clearInterval(this.licenseTimer)
    clearInterval(this.lanHealthTimer)
    clearInterval(this.cloudSyncTimer)
    clearInterval(this.cloudControlTimer)
    for (const timer of this.alwaysOnTimers.values()) clearTimeout(timer)
    this.alwaysOnTimers.clear()
    for (const timer of this.autoOffTimers.values()) clearTimeout(timer)
    this.autoOffTimers.clear()
    for (const deviceId of [...this.offlineConfirms.keys()]) this.cancelOfflineConfirm(deviceId)
    this.history?.flush?.()
    this.lan?.close?.()
    this.cloud?.stop?.()
  }
}
