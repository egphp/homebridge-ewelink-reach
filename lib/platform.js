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
  clamp,
  ewelinkCtToMireds,
  hsvToRgb,
  miredsToEwelinkCt,
  rgbToHsv,
} from './color-utils.js'
import {
  ActivityHistory,
  defaultHistoryPath,
  describeExternalActor,
  describeHapActor,
  loadHapPairedPermissions,
} from './history.js'
import { hasPowerTelemetryUiid, isSensorOnlyKind, kindOf, SIMULATION_ROLES } from './kinds.js'
import { LanControl } from './lan.js'
import {
  authorizeCommand,
  authorizeCoreCommand,
  DEFAULT_ANNUAL_CHECKOUT_URL,
  DEFAULT_CHECKOUT_URL,
  defaultBridgeIdPath,
  defaultLicensePath,
  isTrialLicenseKey,
  isValidLicenseKeyFormat,
  keyHashOf,
  persistBridgeId,
  purgeLicenseEnvelope,
  readLicenseEnvelope,
  readPersistedBridgeId,
  saveLicenseEnvelope,
  syncLicense,
} from './license.js'
import { MatterBridgeAdapter } from './matter-bridge.js'
import { FrigateMotionController } from './motion-automation.js'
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
import {
  extractPowerTelemetry,
  matchOverloadRule,
  parseOverloadRules,
  recordNetworkSample,
} from './telemetry.js'

export const PLUGIN_NAME = 'homebridge-ewelink-reach'
export const PLATFORM_NAME = 'eWeLink'
export const PLUGIN_VERSION = '1.1.0'

const PRO_AUTOMATION_SOURCES = new Set([
  'frigate_motion',
  'auto_off',
  'always_on',
  'always_on_guard',
  'overload_cut',
])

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
const DEFAULT_GARAGE_SECONDS = 18
const DEFAULT_BLIND_SECONDS = 20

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
    this.overloadSince = new Map()
    this.overloadTimers = new Map()
    this.simulationTimers = new Map()
    this.remoteSubButtons = new Set()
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
    this.matterBridge = new MatterBridgeAdapter({
      api,
      pluginName: PLUGIN_NAME,
      platformName: PLATFORM_NAME,
      log,
      platform: this,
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

  isHapActive() {
    if (!this.api?.hap) return false
    if (typeof this.api.isHapEnabled === 'function' && !this.api.isHapEnabled()) return false
    if (typeof this.api.isHapExternalsOnly === 'function' && this.api.isHapExternalsOnly()) return false
    return true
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

  persistBridgeIdOnce(bridgeId) {
    if (this.persistedBridgeId || this.runtime.bridgeId) return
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
    const kind = kindOf(device.uiid, device)
    if (kind === 'multi') {
      if (outlet === 'all') return `${device.name} (All)`
      const num = Number(outlet)
      if (Number.isInteger(num) && num >= 0) {
        return device.names?.[String(num + 1)] || `${device.name} ${num + 1}`
      }
    }
    return device.name || device.deviceId || 'Switch'
  }

  roleOverrideEntry(device, outletIdx = 0) {
    const map = this.config?.deviceOverrides
    if (!device || !map || typeof map !== 'object') return null
    const id = String(device.deviceId || '').trim()
    const name = String(device.name || '').trim()
    const chLabel = kindOf(device.uiid, device) === 'multi' && Number.isInteger(outletIdx)
      ? String(device.names?.[String(outletIdx + 1)] || `${name} ${outletIdx + 1}`).trim()
      : ''
    const keys = [
      `${id}:${outletIdx}`,
      chLabel,
      chLabel.toLowerCase(),
      id,
      id.toLowerCase(),
      name,
      name.toLowerCase(),
    ].filter(Boolean)

    for (const [k, raw] of Object.entries(map)) {
      const kClean = String(k || '').trim()
      if (!keys.includes(kClean) && !keys.includes(kClean.toLowerCase())) continue
      if (typeof raw === 'string') {
        const role = raw.trim().toLowerCase()
        return SIMULATION_ROLES.includes(role) ? { role } : null
      }
      if (raw && typeof raw === 'object') {
        const role = String(raw.role || raw.type || 'switch').trim().toLowerCase()
        return SIMULATION_ROLES.includes(role) ? { ...raw, role } : null
      }
    }
    return null
  }

  roleForDevice(device, outletIdx = 0) {
    const entry = this.roleOverrideEntry(device, outletIdx)
    if (entry?.role) return entry.role
    if (this.isLightDevice(device)) return 'light'
    return 'switch'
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
      characteristic.updateValue?.(err)
    }
  }

  restoreDeviceOnlineInHap(device) {
    if (!device) return
    const kind = kindOf(device.uiid, device)
    if (kind === 'motion') {
      const motionVal = Boolean(this.motionStates.get(device.deviceId))
      this.setChar(`${device.deviceId}:motion`, motionVal)
      return
    }
    if (isSensorOnlyKind(kind)) return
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
    if (!isSensorOnlyKind(kindOf(device.uiid, device))) {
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
    const kind = kindOf(device.uiid, device)
    if (kind === 'multi') return 'all'
    if (kind === 'single') return 'single'
    return 0
  }

  isDeviceCurrentlyOff(device) {
    if (!device) return false
    const kind = kindOf(device.uiid, device)
    if (isSensorOnlyKind(kind)) return false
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
        // Retry once after cooldown if device/network recovers or license activates
      }
    }, waitMs)
    timer.unref?.()
    this.alwaysOnTimers.set(deviceId, timer)
  }

  evaluateOverloadSafety(device, telemetry) {
    if (this.stopped || !device || typeof telemetry?.powerW !== 'number') return
    const rules = parseOverloadRules(this.config?.overloadCutDevices)
    const rule = matchOverloadRule(device, rules)
    if (!rule) return
    const deviceId = device.deviceId
    if (telemetry.powerW <= rule.maxWatts) {
      this.overloadSince.delete(deviceId)
      clearTimeout(this.overloadTimers.get(deviceId))
      this.overloadTimers.delete(deviceId)
      return
    }
    const now = this.nowMs()
    const started = this.overloadSince.get(deviceId) ?? now
    this.overloadSince.set(deviceId, started)
    const holdMs = Math.max(0, Math.round(rule.holdSeconds * 1000))
    const triggerCut = async () => {
      this.overloadTimers.delete(deviceId)
      this.overloadSince.delete(deviceId)
      if (this.stopped) return
      const live = this.deviceById(deviceId) || device
      const currentW = live.telemetry?.powerW ?? telemetry.powerW
      if (typeof currentW === 'number' && currentW <= rule.maxWatts) return
      const outlet = kindOf(live.uiid, live) === 'multi' ? 'all' : (kindOf(live.uiid, live) === 'single' ? 'single' : 0)
      try {
        await this.command(live, outlet, false, {
          direction: 'internal',
          source: 'overload_cut',
          actor: `Overload Safety Guard (${currentW}W > ${rule.maxWatts}W)`,
        })
        this.log.warn(`${live.name} auto-cut OFF due to Watt overload (${currentW}W > ${rule.maxWatts}W)`)
      } catch (err) {
        this.log?.warn?.(`Overload safety cut failed for ${live.name}: ${err?.message || err}`)
      }
    }
    if (now - started >= holdMs) {
      void triggerCut()
    } else if (!this.overloadTimers.has(deviceId)) {
      const t = setTimeout(() => void triggerCut(), holdMs - (now - started))
      t.unref?.()
      this.overloadTimers.set(deviceId, t)
    }
  }

  outletArgFor(device, outletIdx) {
    return kindOf(device?.uiid, device) === 'single' ? 'single' : outletIdx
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
    const kind = kindOf(device.uiid, device)
    if (isSensorOnlyKind(kind)) return 0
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
    if (!device || isSensorOnlyKind(kindOf(device.uiid, device))) return
    const count = kindOf(device.uiid, device) === 'multi' ? Math.max(device.channels || 1, 1) : 1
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
      for (const suffix of ['SWX', 'FAN', 'COV', 'THM', 'TMP', 'HUM', 'SNS', 'BTN']) {
        expectedUuids.add(this.api.hap.uuid.generate(`${deviceId}${suffix}`))
      }
      const maxCh = Math.max(existingDevice?.channels || 4, 4)
      for (let i = 0; i <= maxCh; i += 1) {
        expectedUuids.add(this.api.hap.uuid.generate(`${deviceId}SW${i}`))
        expectedUuids.add(this.api.hap.uuid.generate(`${deviceId}R5_${i}`))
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
    void this.matterBridge.removeDevice(deviceId)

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
    clearTimeout(this.overloadTimers.get(deviceId))
    this.overloadTimers.delete(deviceId)
    this.overloadSince.delete(deviceId)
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
      if (typeof accessory.updateDisplayName === 'function') {
        accessory.updateDisplayName(cleanDisplay)
      } else {
        accessory.displayName = cleanDisplay
        if (accessory._associatedHAPAccessory) {
          accessory._associatedHAPAccessory.displayName = cleanDisplay
        }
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

  configureMatterAccessory(accessory) {
    this.matterBridge.captureCached(accessory)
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
      discoverDiy: this.config.diyMode !== false,
      log: (line) => this.log.info(line),
      onUpdate: (deviceId, params, meta) => this.apply(deviceId, params, meta),
      onSample: (deviceId, sample) => {
        const dev = this.deviceById(deviceId)
        if (dev) recordNetworkSample(dev, sample, this.nowMs())
      },
      onDiyDevice: (diyDev) => {
        if (!this.deviceById(diyDev.deviceId)) {
          diyDev.name = sanitizeHapName(diyDev.name, diyDev.deviceId)
          diyDev.lanOnline = true
          diyDev.online = true
          this.devices.push(diyDev)
          this.publish(diyDev)
          this.saveSoon()
          this.log.info(`Discovered Sonoff DIY device on LAN: ${diyDev.name} (${diyDev.ip || diyDev.deviceId})`)
        }
      },
    })
    for (const device of this.devices) this.lan.remember(device)

    if (this.runtime.monitor === false) {
      this.saveSoon()
      return
    }

    const graceMs = this.runtime.autoOffBootGraceMs !== undefined
      ? Math.max(Number(this.runtime.autoOffBootGraceMs) || 0, 0)
      : AUTO_OFF_BOOT_GRACE_MS
    this.autoOffNotBeforeMs = this.nowMs() + graceMs

    let lanUp = false
    try {
      await this.lan.startMonitor()
      lanUp = true
      this.log('LAN monitor up')
    } catch (error) {
      this.log.warn(`LAN monitor failed to start, continuing with Cloud only: ${error?.message || error}`)
    }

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
      homesFilter: this.config.homes,
      requireCapability: true,
      autoReconnect: this.effectiveCloudAutoReconnect(initialControl),
      paused: startPaused,
      log: (line) => this.log.warn(line),
      onDevices: (list, meta) => this.mergeCloud(list, meta),
      onUpdate: (deviceId, params, meta) => this.apply(deviceId, params, meta),
      onStateChange: (status) => this.persistCloudRuntimeState(status),
    })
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
      this.frigateMotion.reconcile(
        (rule) => this.resolveMotionTargets(rule.devices).some((t) => this.outletBooleanState(t.device, t.outlet, false)),
        { notBeforeMs: this.autoOffNotBeforeMs },
      )
    }

    // Zero external traffic to egphp.com unless user explicitly configured a Reach Pro / Trial key.
    if (this.config.licenseKey) {
      void this.refreshLicense().catch(() => {})
      this.licenseTimer = setInterval(() => {
        void this.refreshLicense().catch(() => {})
      }, LICENSE_SYNC_INTERVAL_MS)
      this.licenseTimer.unref?.()
    } else {
      this.log.info('eWeLink Reach Free Core active (Offline LAN + Cloud). Optional 14-day Reach Pro trial available in Homebridge UI.')
    }

    this.saveSoon()
  }

  async checkLanHealth() {
    if (this.stopped || !this.lan?.probeReachable) return
    const now = this.nowMs()
    const cloudUp = Boolean(this.cloud?.up)
    for (const device of this.devices) {
      if (this.stopped) return
      if (isSensorOnlyKind(kindOf(device.uiid, device))) continue
      if (!device.ip) continue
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

  refreshLicense() {
    if (this.licenseRefreshInFlight) return this.licenseRefreshInFlight
    const run = this.refreshLicenseOnce().finally(() => {
      this.lastLicenseRefreshDoneAt = Date.now()
      if (this.licenseRefreshInFlight === run) this.licenseRefreshInFlight = null
    })
    this.licenseRefreshInFlight = run
    return run
  }

  refreshLicenseAfterCloudUp() {
    if (this.stopped || !this.config?.licenseKey) return false
    if (Date.now() - this.lastLicenseRefreshDoneAt < LICENSE_CLOUD_UP_REFRESH_SKIP_MS) return false
    void this.refreshLicense().catch(() => {})
    return true
  }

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
    // Zero-tracking verification: sends strictly { licenseKey, bridgeId, version }.
    const result = await syncLicense({
      licenseKey,
      bridgeId: this.bridgeId(),
      version: PLUGIN_VERSION,
      apiUrl: this.runtime.licenseApiUrl,
      publicKeyPem: this.runtime.publicKeyPem,
      fetchImpl: this.runtime.fetchImpl,
    })
    if (result.ok && result.grant) {
      this.licenseAuthRejects = 0
      this.licenseFirstRejectAt = 0
      this.license = result.grant
      this.bridgeId()
      const trusted = this.trustedHighWaterMs(result)
      if (trusted !== null) {
        const lowered = trusted < this.highWaterMs
        this.highWaterMs = trusted
        if (lowered) this.saveSoon()
      }
      this.savedHighWaterMs = this.highWaterMs
      try {
        saveLicenseEnvelope(this.licenseFilePath(), result.grant, this.highWaterMs)
      } catch (error) {
        this.log.warn(`license cache not saved: ${error.message}`)
      }
      const label = result.grant.lifetime
        ? 'Lifetime'
        : (isTrialLicenseKey(licenseKey) || result.grant.plan === 'trial'
          ? `14-Day Trial until ${String(result.grant.paidUntil || '').slice(0, 10)}`
          : `paid until ${String(result.grant.paidUntil || '').slice(0, 10)}`)
      this.log.info(`eWeLink Reach Pro verified (${label}, Ed25519 v3 offline grant cached)`)
      return true
    }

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
        `eWeLink Reach Pro subscription inactive (${result.reason}); Free Core LAN + Cloud switching remains active. Renew Pro ($1.99/mo or $12/yr) at ${result.annualCheckoutUrl || result.checkoutUrl || DEFAULT_CHECKOUT_URL}`,
      )
      return false
    }
    this.log.warn(`eWeLink Reach license sync deferred (${result.reason}); using valid offline lease.`)
    return false
  }

  publish(device) {
    const kind = kindOf(device.uiid, device)
    if (kind === 'hub') return

    if (this.matterBridge.isActive()) {
      void this.matterBridge.publishDevice(device)
    }
    if (!this.isHapActive()) return

    if (kind === 'multi') {
      const count = Math.max(device.channels || 1, 1)
      const wholeOverride = this.roleOverrideEntry(device, 0)
      if (wholeOverride?.role === 'blind' && count >= 2) {
        this.bindSimulatedBlind(device, `${device.deviceId}SW0`, device.name, wholeOverride)
        return
      }
      for (let index = 0; index <= count; index += 1) {
        const name = index === 0
          ? device.name
          : (device.names?.[String(index)] || `${device.name} ${index}`)
        const outlet = index === 0 ? 'all' : index - 1
        const roleInfo = index === 0 ? null : this.roleOverrideEntry(device, index - 1)
        this.bindSwitchOrSimulation(device, `${device.deviceId}SW${index}`, name, outlet, roleInfo)
      }
      return
    }
    if (kind === 'motion') {
      this.bindMotion(device)
      return
    }
    if (kind === 'dimmer' || kind === 'light_cct' || kind === 'light_rgb') {
      this.bindAdvancedLight(device, kind)
      return
    }
    if (kind === 'fan') {
      this.bindFan(device)
      return
    }
    if (kind === 'cover') {
      this.bindCover(device)
      return
    }
    if (kind === 'thermostat') {
      this.bindThermostat(device)
      return
    }
    if (kind === 'sensor_th') {
      this.bindTempHumiditySensor(device)
      return
    }
    if (kind === 'sensor_contact' || kind === 'sensor_leak' || kind === 'sensor_smoke') {
      this.bindBinaryAlertSensor(device, kind)
      return
    }
    if (kind === 'remote_button') {
      this.bindRemoteButton(device, `${device.deviceId}BTN`, device.name)
      return
    }

    const outlet = kind === 'single' ? 'single' : 0
    const roleInfo = this.roleOverrideEntry(device, 0)
    this.bindSwitchOrSimulation(device, `${device.deviceId}SWX`, device.name, outlet, roleInfo)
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

  bindSwitchOrSimulation(device, seed, name, outlet, roleInfo = null) {
    const role = roleInfo?.role || null
    const uuid = this.api.hap.uuid.generate(seed)
    const existingAcc = this.cached.get(uuid)

    // Never mutate an already-cached Switch/Lightbulb accessory unless user explicitly set a simulation role
    if (!existingAcc || roleInfo) {
      if (role === 'garage' && this.api.hap.Service.GarageDoorOpener) {
        this.bindSimulatedGarage(device, seed, name, outlet, roleInfo)
        return
      }
      if (role === 'valve' && this.api.hap.Service.Valve) {
        this.bindSimulatedValve(device, seed, name, outlet, roleInfo)
        return
      }
      if (role === 'lock' && this.api.hap.Service.LockMechanism) {
        this.bindSimulatedLock(device, seed, name, outlet)
        return
      }
      if (role === 'fan' && this.api.hap.Service.Fanv2) {
        this.bindSimulatedFan(device, seed, name, outlet)
        return
      }
      if (role === 'outlet' && this.api.hap.Service.Outlet) {
        this.bindOutlet(device, seed, name, outlet)
        return
      }
    }
    this.bindSwitch(device, seed, name, outlet, role === 'light')
  }

  bindSwitch(device, seed, name, outlet, forceLight = false) {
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
    } else if ((forceLight || this.isLightDevice(device)) && LightbulbService) {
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
      if (!value && this.isAlwaysOn(liveDevice) && this.isProActive()) {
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

  bindOutlet(device, seed, name, outlet) {
    const cleanName = sanitizeHapName(name, device.deviceId)
    const Svc = this.api.hap.Service.Outlet
    const Ch = this.api.hap.Characteristic
    const accessory = this.accessory(device, seed, cleanName, this.api.hap.Categories.OUTLET ?? 7, Svc)
    if (!accessory) return
    const service = accessory.getService(Svc) || accessory.addService(Svc, cleanName)
    const onChar = service.getCharacteristic(Ch.On)
    const inUseChar = Ch.OutletInUse ? service.getCharacteristic(Ch.OutletInUse) : null
    const deviceId = device.deviceId
    const initial = this.outletBooleanState(device, outlet, false)
    onChar.updateValue?.(initial)
    inUseChar?.updateValue?.(typeof device.telemetry?.powerW === 'number' ? device.telemetry.powerW > 0.5 : initial)
    onChar.onGet?.(() => {
      const live = this.deviceById(deviceId) || device
      if (!this.isDeviceReachable(live)) throw this.communicationFailure()
      return Boolean(onChar.value)
    })
    onChar.onSet(async (value, _ctx, conn) => {
      const live = this.deviceById(deviceId) || device
      const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
      await this.command(live, outlet, Boolean(value), actorInfo)
      inUseChar?.updateValue?.(Boolean(value))
    })
    this.live.set(`${device.deviceId}:${outlet}`, onChar)
    if (inUseChar) this.live.set(`${device.deviceId}:inuse`, inUseChar)
  }

  bindSimulatedFan(device, seed, name, outlet) {
    const cleanName = sanitizeHapName(name, device.deviceId)
    const Svc = this.api.hap.Service.Fanv2
    const Ch = this.api.hap.Characteristic
    const accessory = this.accessory(device, seed, cleanName, this.api.hap.Categories.FAN ?? 3, Svc)
    if (!accessory) return
    const service = accessory.getService(Svc) || accessory.addService(Svc, cleanName)
    const activeChar = service.getCharacteristic(Ch.Active)
    const deviceId = device.deviceId
    activeChar.updateValue?.(this.outletBooleanState(device, outlet, false) ? 1 : 0)
    activeChar.onSet(async (val, _ctx, conn) => {
      const live = this.deviceById(deviceId) || device
      const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
      await this.command(live, outlet, Number(val) === 1, actorInfo)
    })
  }

  bindSimulatedValve(device, seed, name, outlet, roleInfo = {}) {
    const cleanName = sanitizeHapName(name, device.deviceId)
    const Svc = this.api.hap.Service.Valve
    const Ch = this.api.hap.Characteristic
    const accessory = this.accessory(device, seed, cleanName, this.api.hap.Categories.FAUCET ?? 29, Svc)
    if (!accessory) return
    const service = accessory.getService(Svc) || accessory.addService(Svc, cleanName)
    if (Ch.ValveType) service.setCharacteristic(Ch.ValveType, roleInfo.irrigation ? 1 : 0)
    const activeChar = service.getCharacteristic(Ch.Active)
    const inUseChar = Ch.InUse ? service.getCharacteristic(Ch.InUse) : null
    const init = this.outletBooleanState(device, outlet, false) ? 1 : 0
    activeChar.updateValue?.(init)
    inUseChar?.updateValue?.(init)
    const deviceId = device.deviceId
    activeChar.onSet(async (val, _ctx, conn) => {
      const live = this.deviceById(deviceId) || device
      const isOn = Number(val) === 1
      const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
      await this.command(live, outlet, isOn, actorInfo)
      inUseChar?.updateValue?.(isOn ? 1 : 0)
    })
  }

  bindSimulatedLock(device, seed, name, outlet) {
    const cleanName = sanitizeHapName(name, device.deviceId)
    const Svc = this.api.hap.Service.LockMechanism
    const Ch = this.api.hap.Characteristic
    const accessory = this.accessory(device, seed, cleanName, this.api.hap.Categories.DOOR_LOCK ?? 6, Svc)
    if (!accessory) return
    const service = accessory.getService(Svc) || accessory.addService(Svc, cleanName)
    const curChar = service.getCharacteristic(Ch.LockCurrentState)
    const tgtChar = service.getCharacteristic(Ch.LockTargetState)
    const isUnlocked = this.outletBooleanState(device, outlet, false)
    curChar.updateValue?.(isUnlocked ? 0 : 1)
    tgtChar.updateValue?.(isUnlocked ? 0 : 1)
    const deviceId = device.deviceId
    tgtChar.onSet(async (val, _ctx, conn) => {
      const live = this.deviceById(deviceId) || device
      const unlock = Number(val) === 0
      const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
      await this.command(live, outlet, unlock, actorInfo)
      curChar.updateValue?.(unlock ? 0 : 1)
    })
  }

  bindSimulatedGarage(device, seed, name, outlet, roleInfo = {}) {
    const cleanName = sanitizeHapName(name, device.deviceId)
    const Svc = this.api.hap.Service.GarageDoorOpener
    const Ch = this.api.hap.Characteristic
    const accessory = this.accessory(device, seed, cleanName, this.api.hap.Categories.GARAGE_DOOR_OPENER ?? 4, Svc)
    if (!accessory) return
    const service = accessory.getService(Svc) || accessory.addService(Svc, cleanName)
    const curChar = service.getCharacteristic(Ch.CurrentDoorState)
    const tgtChar = service.getCharacteristic(Ch.TargetDoorState)
    if (Ch.ObstructionDetected) service.getCharacteristic(Ch.ObstructionDetected).updateValue?.(false)
    const opMs = Math.max(2000, Math.round((Number(roleInfo.operationSeconds) || DEFAULT_GARAGE_SECONDS) * 1000))
    const initOpen = Boolean(device.garageOpen)
    curChar.updateValue?.(initOpen ? 0 : 1)
    tgtChar.updateValue?.(initOpen ? 0 : 1)
    const deviceId = device.deviceId
    tgtChar.onSet(async (val, _ctx, conn) => {
      const live = this.deviceById(deviceId) || device
      const wantOpen = Number(val) === 0
      const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
      await this.command(live, outlet, true, actorInfo)
      if (roleInfo.pulse !== false) {
        setTimeout(() => {
          void this.command(live, outlet, false, { ...actorInfo, silentHistory: true }).catch(() => {})
        }, 700).unref?.()
      }
      curChar.updateValue?.(wantOpen ? 2 : 3) // OPENING / CLOSING
      clearTimeout(this.simulationTimers.get(seed))
      const t = setTimeout(() => {
        this.simulationTimers.delete(seed)
        live.garageOpen = wantOpen
        curChar.updateValue?.(wantOpen ? 0 : 1)
        this.saveSoon()
      }, opMs)
      t.unref?.()
      this.simulationTimers.set(seed, t)
    })
  }

  // Race-free 2-channel timed blind simulation (open = ch0, close = ch1, serialized stop-before-reverse).
  bindSimulatedBlind(device, seed, name, roleInfo = {}) {
    const cleanName = sanitizeHapName(name, device.deviceId)
    const Svc = this.api.hap.Service.WindowCovering
    const Ch = this.api.hap.Characteristic
    const accessory = this.accessory(device, seed, cleanName, this.api.hap.Categories.WINDOW_COVERING ?? 14, Svc)
    if (!accessory) return
    const service = accessory.getService(Svc) || accessory.addService(Svc, cleanName)
    const curChar = service.getCharacteristic(Ch.CurrentPosition)
    const tgtChar = service.getCharacteristic(Ch.TargetPosition)
    const stateChar = Ch.PositionState ? service.getCharacteristic(Ch.PositionState) : null
    const travelSec = Math.max(3, Number(roleInfo.travelSeconds) || DEFAULT_BLIND_SECONDS)
    let currentPos = clamp(device.coverPosition ?? 0, 0, 100)
    let moveStartedAt = 0
    let moveDirection = 0 // +1 opening, -1 closing, 0 stopped
    curChar.updateValue?.(currentPos)
    tgtChar.updateValue?.(currentPos)
    stateChar?.updateValue?.(2)

    const settlePositionNow = () => {
      if (moveDirection !== 0 && moveStartedAt > 0) {
        const elapsedSec = (Date.now() - moveStartedAt) / 1000
        const deltaPct = (elapsedSec / travelSec) * 100 * moveDirection
        currentPos = Math.round(clamp(currentPos + deltaPct, 0, 100))
      }
      moveDirection = 0
      moveStartedAt = 0
      return currentPos
    }

    const deviceId = device.deviceId
    tgtChar.onSet(async (targetVal, _ctx, conn) => {
      const live = this.deviceById(deviceId) || device
      const target = Math.round(clamp(targetVal, 0, 100))
      const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
      clearTimeout(this.simulationTimers.get(seed))
      const startPos = settlePositionNow()
      const diff = target - startPos
      if (Math.abs(diff) < 2) {
        await this.command(live, 'all', false, { ...actorInfo, silentHistory: true }).catch(() => {})
        stateChar?.updateValue?.(2)
        curChar.updateValue?.(target)
        return
      }
      const openRelay = diff > 0 ? 0 : 1
      const oppositeRelay = diff > 0 ? 1 : 0
      // Stop opposite relay first so retargeting never overlaps both motor windings
      if (this.outletBooleanState(live, oppositeRelay, false)) {
        await this.command(live, oppositeRelay, false, { ...actorInfo, silentHistory: true })
      }
      await this.command(live, openRelay, true, actorInfo)
      moveDirection = diff > 0 ? 1 : -1
      moveStartedAt = Date.now()
      stateChar?.updateValue?.(diff > 0 ? 1 : 0)
      const runMs = Math.round((Math.abs(diff) / 100) * travelSec * 1000)
      const t = setTimeout(async () => {
        this.simulationTimers.delete(seed)
        currentPos = target
        moveDirection = 0
        moveStartedAt = 0
        live.coverPosition = target
        stateChar?.updateValue?.(2)
        curChar.updateValue?.(target)
        this.saveSoon()
        if (target !== 0 && target !== 100) {
          await this.command(live, openRelay, false, { ...actorInfo, silentHistory: true }).catch(() => {})
        }
      }, runMs)
      t.unref?.()
      this.simulationTimers.set(seed, t)
    })
  }

  bindAdvancedLight(device, kind) {
    const cleanName = sanitizeHapName(device.name, device.deviceId)
    const Svc = this.api.hap.Service.Lightbulb
    const Ch = this.api.hap.Characteristic
    const accessory = this.accessory(device, `${device.deviceId}SWX`, cleanName, this.api.hap.Categories.LIGHTBULB ?? 5, Svc)
    if (!accessory) return
    const service = accessory.getService(Svc) || accessory.addService(Svc, cleanName)
    const deviceId = device.deviceId
    const onChar = service.getCharacteristic(Ch.On)
    onChar.updateValue?.(this.outletBooleanState(device, 'single', false))
    onChar.onGet?.(() => {
      const live = this.deviceById(deviceId) || device
      if (!this.isDeviceReachable(live)) throw this.communicationFailure()
      return Boolean(onChar.value)
    })
    onChar.onSet(async (val, _ctx, conn) => {
      const live = this.deviceById(deviceId) || device
      const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
      await this.command(live, 'single', Boolean(val), actorInfo)
    })
    this.live.set(`${device.deviceId}:single`, onChar)

    if (Ch.Brightness) {
      const bChar = service.getCharacteristic(Ch.Brightness)
      bChar.updateValue?.(clamp(device.brightness ?? 100, 1, 100))
      bChar.onSet(async (val, _ctx, conn) => {
        const live = this.deviceById(deviceId) || device
        const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
        await this.setLightBrightness(live, Number(val), actorInfo)
      })
      this.live.set(`${device.deviceId}:brightness`, bChar)
    }

    if ((kind === 'light_cct' || kind === 'light_rgb') && Ch.ColorTemperature) {
      const ctChar = service.getCharacteristic(Ch.ColorTemperature)
      ctChar.updateValue?.(clamp(device.colorTempMireds ?? 250, 140, 500))
      ctChar.onSet(async (val, _ctx, conn) => {
        const live = this.deviceById(deviceId) || device
        const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
        await this.setLightColorTemp(live, Number(val), actorInfo)
      })
      this.live.set(`${device.deviceId}:ct`, ctChar)
    }

    if (kind === 'light_rgb' && Ch.Hue && Ch.Saturation) {
      const hChar = service.getCharacteristic(Ch.Hue)
      const sChar = service.getCharacteristic(Ch.Saturation)
      hChar.updateValue?.(clamp(device.hue ?? 0, 0, 360))
      sChar.updateValue?.(clamp(device.saturation ?? 0, 0, 100))
      hChar.onSet(async (val, _ctx, conn) => {
        const live = this.deviceById(deviceId) || device
        const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
        await this.setLightHsv(live, Number(val), live.saturation ?? 100, actorInfo)
      })
      sChar.onSet(async (val, _ctx, conn) => {
        const live = this.deviceById(deviceId) || device
        const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
        await this.setLightHsv(live, live.hue ?? 0, Number(val), actorInfo)
      })
      this.live.set(`${device.deviceId}:hue`, hChar)
      this.live.set(`${device.deviceId}:sat`, sChar)
    }
  }

  bindFan(device) {
    const cleanName = sanitizeHapName(device.name, device.deviceId)
    const Svc = this.api.hap.Service.Fanv2
    const Ch = this.api.hap.Characteristic
    if (Svc) {
      const accessory = this.accessory(device, `${device.deviceId}FAN`, cleanName, this.api.hap.Categories.FAN ?? 3, Svc)
      if (accessory) {
        const service = accessory.getService(Svc) || accessory.addService(Svc, cleanName)
        const activeChar = service.getCharacteristic(Ch.Active)
        const speedChar = Ch.RotationSpeed ? service.getCharacteristic(Ch.RotationSpeed) : null
        const speed = clamp(device.fanSpeedPct ?? 0, 0, 100)
        activeChar.updateValue?.(speed > 0 ? 1 : 0)
        speedChar?.updateValue?.(speed)
        const deviceId = device.deviceId
        activeChar.onSet(async (val, _ctx, conn) => {
          const live = this.deviceById(deviceId) || device
          const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
          const nextPct = Number(val) === 1 ? (live.fanSpeedPct > 0 ? live.fanSpeedPct : 33) : 0
          await this.setFanSpeed(live, nextPct, actorInfo)
        })
        speedChar?.onSet(async (val, _ctx, conn) => {
          const live = this.deviceById(deviceId) || device
          const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
          await this.setFanSpeed(live, Number(val), actorInfo)
        })
        this.live.set(`${device.deviceId}:fanActive`, activeChar)
        if (speedChar) this.live.set(`${device.deviceId}:fanSpeed`, speedChar)
      }
    }
    this.bindSwitch(device, `${device.deviceId}SW1`, `${cleanName} Light`, 0, true)
  }

  bindCover(device) {
    const cleanName = sanitizeHapName(device.name, device.deviceId)
    const Svc = this.api.hap.Service.WindowCovering
    const Ch = this.api.hap.Characteristic
    if (!Svc) return
    const accessory = this.accessory(device, `${device.deviceId}COV`, cleanName, this.api.hap.Categories.WINDOW_COVERING ?? 14, Svc)
    if (!accessory) return
    const service = accessory.getService(Svc) || accessory.addService(Svc, cleanName)
    const curChar = service.getCharacteristic(Ch.CurrentPosition)
    const tgtChar = service.getCharacteristic(Ch.TargetPosition)
    const stateChar = Ch.PositionState ? service.getCharacteristic(Ch.PositionState) : null
    const pos = clamp(device.coverPosition ?? 0, 0, 100)
    curChar.updateValue?.(pos)
    tgtChar.updateValue?.(pos)
    stateChar?.updateValue?.(2)
    const deviceId = device.deviceId
    tgtChar.onSet(async (val, _ctx, conn) => {
      const live = this.deviceById(deviceId) || device
      const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
      await this.setCoverPosition(live, Number(val), actorInfo)
    })
    this.live.set(`${device.deviceId}:coverPos`, curChar)
    this.live.set(`${device.deviceId}:coverTarget`, tgtChar)
  }

  bindThermostat(device) {
    const cleanName = sanitizeHapName(device.name, device.deviceId)
    const Svc = this.api.hap.Service.Thermostat
    const Ch = this.api.hap.Characteristic
    if (!Svc) return
    const accessory = this.accessory(device, `${device.deviceId}THM`, cleanName, this.api.hap.Categories.THERMOSTAT ?? 9, Svc)
    if (!accessory) return
    const service = accessory.getService(Svc) || accessory.addService(Svc, cleanName)
    const curState = service.getCharacteristic(Ch.CurrentHeatingCoolingState)
    const tgtState = service.getCharacteristic(Ch.TargetHeatingCoolingState)
    const curTemp = service.getCharacteristic(Ch.CurrentTemperature)
    const tgtTemp = service.getCharacteristic(Ch.TargetTemperature)
    const isOn = this.outletBooleanState(device, 'single', false)
    curState.updateValue?.(isOn ? 1 : 0)
    tgtState.updateValue?.(isOn ? 1 : 0)
    curTemp.updateValue?.(clamp(device.temperatureC ?? 22, -40, 100))
    tgtTemp.updateValue?.(clamp(device.targetTemperatureC ?? 22, 10, 38))
    const deviceId = device.deviceId
    tgtState.onSet(async (val, _ctx, conn) => {
      const live = this.deviceById(deviceId) || device
      const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
      await this.command(live, 'single', Number(val) !== 0, actorInfo)
      curState.updateValue?.(Number(val) !== 0 ? 1 : 0)
    })
    tgtTemp.onSet(async (val, _ctx, conn) => {
      const live = this.deviceById(deviceId) || device
      const actorInfo = describeHapActor(conn, this.pairedPermissions, this.config?.clientNames)
      await this.setThermostatTarget(live, Number(val), actorInfo)
    })
    this.live.set(`${device.deviceId}:thmTemp`, curTemp)
    this.live.set(`${device.deviceId}:thmTarget`, tgtTemp)
    this.live.set(`${device.deviceId}:single`, curState)
  }

  bindTempHumiditySensor(device) {
    const cleanName = sanitizeHapName(device.name, device.deviceId)
    const TempSvc = this.api.hap.Service.TemperatureSensor
    const HumSvc = this.api.hap.Service.HumiditySensor
    const Ch = this.api.hap.Characteristic
    if (!TempSvc) return
    const accessory = this.accessory(device, `${device.deviceId}TMP`, cleanName, this.api.hap.Categories.SENSOR ?? 10, TempSvc)
    if (!accessory) return
    const tService = accessory.getService(TempSvc) || accessory.addService(TempSvc, cleanName)
    const tChar = tService.getCharacteristic(Ch.CurrentTemperature)
    tChar.updateValue?.(clamp(device.temperatureC ?? 20, -40, 100))
    this.live.set(`${device.deviceId}:temp`, tChar)
    if (HumSvc && Ch.CurrentRelativeHumidity) {
      const hService = accessory.getService(HumSvc) || accessory.addService?.(HumSvc, `${cleanName} Humidity`)
      const hChar = hService?.getCharacteristic?.(Ch.CurrentRelativeHumidity)
      if (hChar) {
        hChar.updateValue?.(clamp(device.humidityPct ?? 50, 0, 100))
        this.live.set(`${device.deviceId}:hum`, hChar)
      }
    }
  }

  bindBinaryAlertSensor(device, kind) {
    const cleanName = sanitizeHapName(device.name, device.deviceId)
    const SvcMap = {
      sensor_contact: this.api.hap.Service.ContactSensor,
      sensor_leak: this.api.hap.Service.LeakSensor,
      sensor_smoke: this.api.hap.Service.SmokeSensor,
    }
    const ChMap = {
      sensor_contact: this.api.hap.Characteristic.ContactSensorState,
      sensor_leak: this.api.hap.Characteristic.LeakDetected,
      sensor_smoke: this.api.hap.Characteristic.SmokeDetected,
    }
    const Svc = SvcMap[kind]
    const ChType = ChMap[kind]
    if (!Svc || !ChType) return
    const accessory = this.accessory(device, `${device.deviceId}SNS`, cleanName, this.api.hap.Categories.SENSOR ?? 10, Svc)
    if (!accessory) return
    const service = accessory.getService(Svc) || accessory.addService(Svc, cleanName)
    const ch = service.getCharacteristic(ChType)
    const initVal = kind === 'sensor_contact'
      ? (device.contactOpen ? 1 : 0)
      : (kind === 'sensor_leak' ? (device.leakDetected ? 1 : 0) : (device.smokeDetected ? 1 : 0))
    ch.updateValue?.(initVal)
    this.live.set(`${device.deviceId}:alert`, ch)
  }

  bindRemoteButton(device, seed, name) {
    const cleanName = sanitizeHapName(name, device.deviceId)
    const Svc = this.api.hap.Service.StatelessProgrammableSwitch
    const Ch = this.api.hap.Characteristic
    if (!Svc || !Ch?.ProgrammableSwitchEvent) return
    const accessory = this.accessory(device, seed, cleanName, this.api.hap.Categories.PROGRAMMABLE_SWITCH ?? 15, Svc)
    if (!accessory) return
    const service = accessory.getService(Svc) || accessory.addService(Svc, cleanName)
    const ch = service.getCharacteristic(Ch.ProgrammableSwitchEvent)
    this.live.set(`${seed}:btn`, ch)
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
      if (kindOf(device.uiid, device) === 'hub') return null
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

  mintProCapability(deviceId, now = new Date()) {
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

  isProActive(now = this.now ? this.now() : new Date()) {
    return Boolean(this.mintProCapability('__pro_check__', now))
  }

  mintCommandCapability(deviceId, now = new Date(), { requirePro = false } = {}) {
    const proCap = this.mintProCapability(deviceId, now)
    if (proCap) return proCap
    if (requirePro) return null
    return authorizeCoreCommand(deviceId)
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
      this.matterBridge.syncSwitchState(device, 'all', Boolean(on))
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
    if (kindOf(device.uiid, device) === 'multi') {
      this.setChar(`${device.deviceId}:all`, this.outletBooleanState(device, 'all', false))
    }
    this.matterBridge.syncSwitchState(device, outlet, Boolean(on))
    this.lan?.remember?.(device)
    this.saveSoon()
  }

  async sendDeviceParams(device, { lanSuffix = null, lanParams = null, cloudParams = null }, origin = null) {
    const now = this.now ? this.now() : new Date()
    const capability = this.mintCommandCapability(device.deviceId, now, { requirePro: false })
    if (!capability) throw this.communicationFailure()
    const deadline = Date.now() + SET_BUDGET_MS
    const cloudUp = Boolean(this.cloud?.up)
    const lanBudget = cloudUp ? LAN_WITH_CLOUD_MAX_MS : SET_BUDGET_MS - 50
    const lanDeadline = Math.min(Date.now() + lanBudget, deadline)

    if (lanSuffix && lanParams && this.lan?.sendParams && (this.lan.hasAddress ? this.lan.hasAddress(device.deviceId) : Boolean(device.ip))) {
      const abort = new AbortController()
      try {
        await this.withinBudget(
          () => this.lan.sendParams(device.deviceId, lanSuffix, lanParams, capability, { signal: abort.signal }),
          lanDeadline,
          'LAN timeout',
          () => abort.abort(),
        )
        device.lanOnline = true
        this.setDeviceOnline(device, true, { silentHistory: true, hasFreshState: true })
        return 'lan'
      } catch {
        abort.abort()
      }
    }

    if (!cloudUp || !cloudParams) {
      throw this.communicationFailure()
    }
    try {
      await this.withinBudget(() => this.cloud.updateDevice(device, cloudParams, capability), deadline, 'cloud timeout')
      device.cloudOnline = true
      this.setDeviceOnline(device, true, { silentHistory: true, hasFreshState: true })
      return 'cloud'
    } catch {
      throw this.communicationFailure()
    }
  }

  async setLightBrightness(device, brightnessPct, origin = null) {
    const pct = Math.round(clamp(brightnessPct, 1, 100))
    const kind = kindOf(device.uiid, device)
    const lanParams = kind === 'dimmer' ? { switch: 'on', brightness: pct } : null
    const cloudParams = kind === 'dimmer'
      ? { switch: 'on', brightness: pct }
      : { switch: 'on', bright: pct, ltype: 'white', white: { br: pct, ct: miredsToEwelinkCt(device.colorTempMireds ?? 250) } }
    await this.sendDeviceParams(device, { lanSuffix: lanParams ? 'dimmable' : null, lanParams, cloudParams }, origin)
    device.brightness = pct
    device.outlets = ['on']
    this.setChar(`${device.deviceId}:single`, true)
    this.live.get(`${device.deviceId}:brightness`)?.updateValue?.(pct)
    this.matterBridge.syncSwitchState(device, 'single', true)
    this.matterBridge.syncSensorOrExtendedState(device)
    this.saveSoon()
  }

  async setLightColorTemp(device, mireds, origin = null) {
    const m = Math.round(clamp(mireds, 140, 500))
    const ct = miredsToEwelinkCt(m)
    const br = clamp(device.brightness ?? 100, 1, 100)
    const cloudParams = {
      switch: 'on',
      ct,
      ltype: 'white',
      white: { br, ct },
    }
    await this.sendDeviceParams(device, { cloudParams }, origin)
    device.colorTempMireds = m
    device.outlets = ['on']
    this.live.get(`${device.deviceId}:ct`)?.updateValue?.(m)
    this.matterBridge.syncSensorOrExtendedState(device)
    this.saveSoon()
  }

  async setLightHsv(device, hue, saturation, origin = null) {
    const h = Math.round(clamp(hue, 0, 360))
    const s = Math.round(clamp(saturation, 0, 100))
    const br = clamp(device.brightness ?? 100, 1, 100)
    const { r, g, b } = hsvToRgb(h, s, br)
    const cloudParams = {
      switch: 'on',
      colorR: r,
      colorG: g,
      colorB: b,
      mode: 1,
      ltype: 'color',
      color: { br, r, g, b },
    }
    await this.sendDeviceParams(device, { cloudParams }, origin)
    device.hue = h
    device.saturation = s
    device.outlets = ['on']
    this.live.get(`${device.deviceId}:hue`)?.updateValue?.(h)
    this.live.get(`${device.deviceId}:sat`)?.updateValue?.(s)
    this.matterBridge.syncSensorOrExtendedState(device)
    this.saveSoon()
  }

  async setFanSpeed(device, speedPct, origin = null) {
    const pct = Math.round(clamp(speedPct, 0, 100))
    // Sonoff iFan03/04: outlet 1 = fan power, outlet 2/3 encode Low/Med/High
    let switches
    if (pct <= 0) {
      switches = [{ outlet: 1, switch: 'off' }]
    } else if (pct <= 34) {
      switches = [{ outlet: 1, switch: 'on' }, { outlet: 2, switch: 'off' }, { outlet: 3, switch: 'off' }]
    } else if (pct <= 67) {
      switches = [{ outlet: 1, switch: 'on' }, { outlet: 2, switch: 'on' }, { outlet: 3, switch: 'off' }]
    } else {
      switches = [{ outlet: 1, switch: 'on' }, { outlet: 2, switch: 'off' }, { outlet: 3, switch: 'on' }]
    }
    await this.sendDeviceParams(device, {
      lanSuffix: 'switches',
      lanParams: { switches },
      cloudParams: { switches },
    }, origin)
    device.fanSpeedPct = pct
    this.live.get(`${device.deviceId}:fanActive`)?.updateValue?.(pct > 0 ? 1 : 0)
    this.live.get(`${device.deviceId}:fanSpeed`)?.updateValue?.(pct)
    this.matterBridge.syncSensorOrExtendedState(device)
    this.saveSoon()
  }

  async setCoverPosition(device, openPct, origin = null) {
    const pct = Math.round(clamp(openPct, 0, 100))
    const isDualMotor = Number(device.uiid) === 126 || Number(device.uiid) === 165
    const params = isDualMotor
      ? { location: pct }
      : (Number(device.uiid) === 11 ? { setclose: 100 - pct } : { currLocation: pct, location: pct, openPercent: pct })
    await this.sendDeviceParams(device, {
      lanSuffix: isDualMotor ? 'motor' : null,
      lanParams: isDualMotor ? params : null,
      cloudParams: params,
    }, origin)
    device.coverPosition = pct
    this.live.get(`${device.deviceId}:coverPos`)?.updateValue?.(pct)
    this.live.get(`${device.deviceId}:coverTarget`)?.updateValue?.(pct)
    this.matterBridge.syncSensorOrExtendedState(device)
    this.saveSoon()
  }

  async stopCover(device, origin = null) {
    const isDualMotor = Number(device.uiid) === 126 || Number(device.uiid) === 165
    const params = isDualMotor ? { motorTurn: 0 } : { pause: 'on', switch: 'pause' }
    await this.sendDeviceParams(device, {
      lanSuffix: isDualMotor ? 'motor' : null,
      lanParams: isDualMotor ? params : null,
      cloudParams: params,
    }, origin)
  }

  async setThermostatTarget(device, targetC, origin = null) {
    const t = Math.round(clamp(targetC, 5, 45) * 10) / 10
    const cloudParams = { targetTemp: t, temp: t, mainSwitch: 'on', switch: 'on' }
    await this.sendDeviceParams(device, { cloudParams }, origin)
    device.targetTemperatureC = t
    this.live.get(`${device.deviceId}:thmTarget`)?.updateValue?.(t)
    this.matterBridge.syncSensorOrExtendedState(device)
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
    const requirePro = PRO_AUTOMATION_SOURCES.has(actorInfo.source)
    const capability = this.mintCommandCapability(device.deviceId, now, { requirePro })
    if (!capability) {
      const ts = Date.now()
      if (ts - this.lastLicenseWarnAt > LICENSE_WARN_INTERVAL_MS) {
        this.lastLicenseWarnAt = ts
        this.log.warn(`eWeLink Reach Pro required for ${actorInfo.source} automation ($1.99/mo or $12/yr, 14-day free trial in UI): ${DEFAULT_ANNUAL_CHECKOUT_URL || DEFAULT_CHECKOUT_URL}`)
      }
      this.requestLicenseRefreshSoon()
      throw this.communicationFailure()
    }

    const isManualInternal = !PRO_AUTOMATION_SOURCES.has(actorInfo.source)

    this.markInternalIntent(device, outlet, Boolean(on))
    if (!on && isManualInternal) {
      this.frigateMotion?.noteManualOff((rule) => this.ruleTouchesOutlet(rule, device, outlet), actorInfo.source || 'apple_home')
    }

    const totalDeadline = Date.now() + SET_BUDGET_MS
    const cloudAvailable = Boolean(this.cloud?.up) && !device.diy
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

    const outletKey = kindOf(device.uiid, device) === 'single' ? 'single' : outletIdx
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

  applyExtendedDeviceTelemetryAndState(device, params, meta = {}) {
    const now = this.nowMs()
    let dirty = false

    if (params.rssi !== undefined) {
      recordNetworkSample(device, { rssi: params.rssi }, now)
      device.rssi = device.netHealth?.rssi ?? device.rssi
    }

    const tel = extractPowerTelemetry(device, params, now)
    if (tel) {
      dirty = true
      const inUseChar = this.live.get(`${device.deviceId}:inuse`)
      if (inUseChar && typeof tel.powerW === 'number') {
        inUseChar.updateValue?.(tel.powerW > 0.5)
      }
      this.matterBridge.syncPowerTelemetry(device)
      this.evaluateOverloadSafety(device, tel)
    }

    const kind = kindOf(device.uiid, device)

    // Light brightness / CCT / RGB
    const rawBr = params.brightness ?? params.bright ?? params.white?.br ?? params.color?.br
    if (rawBr !== undefined && Number.isFinite(Number(rawBr))) {
      device.brightness = clamp(Number(rawBr), 1, 100)
      this.live.get(`${device.deviceId}:brightness`)?.updateValue?.(device.brightness)
      dirty = true
    }
    const rawCt = params.ct ?? params.white?.ct
    if (rawCt !== undefined && Number.isFinite(Number(rawCt))) {
      device.colorTempMireds = ewelinkCtToMireds(Number(rawCt))
      this.live.get(`${device.deviceId}:ct`)?.updateValue?.(device.colorTempMireds)
      dirty = true
    }
    const r = params.colorR ?? params.color?.r
    const g = params.colorG ?? params.color?.g
    const b = params.colorB ?? params.color?.b
    if (r !== undefined && g !== undefined && b !== undefined) {
      const hsv = rgbToHsv(r, g, b)
      device.hue = hsv.h
      device.saturation = hsv.s
      this.live.get(`${device.deviceId}:hue`)?.updateValue?.(hsv.h)
      this.live.get(`${device.deviceId}:sat`)?.updateValue?.(hsv.s)
      dirty = true
    }

    // iFan03/04 fan speeds from switches[1..3]
    if (kind === 'fan' && Array.isArray(params.switches)) {
      const byOut = new Map(params.switches.map((s) => [s.outlet, s.switch]))
      if (byOut.has(1)) {
        const fanOn = byOut.get(1) === 'on'
        const s2 = byOut.get(2) === 'on'
        const s3 = byOut.get(3) === 'on'
        const pct = !fanOn ? 0 : (s3 ? 100 : (s2 ? 66 : 33))
        device.fanSpeedPct = pct
        this.live.get(`${device.deviceId}:fanActive`)?.updateValue?.(pct > 0 ? 1 : 0)
        this.live.get(`${device.deviceId}:fanSpeed`)?.updateValue?.(pct)
        dirty = true
      }
    }

    // Cover / Curtain position
    const rawLoc = params.currLocation ?? params.location ?? params.openPercent ?? (params.setclose !== undefined ? 100 - Number(params.setclose) : undefined)
    if (rawLoc !== undefined && Number.isFinite(Number(rawLoc))) {
      device.coverPosition = clamp(Number(rawLoc), 0, 100)
      this.live.get(`${device.deviceId}:coverPos`)?.updateValue?.(device.coverPosition)
      this.live.get(`${device.deviceId}:coverTarget`)?.updateValue?.(device.coverPosition)
      dirty = true
    }

    // Temperature & Humidity (TH10/16/THR316/NSPanel/SNZB-02; Zigbee reports 2350 = 23.50C)
    const rawTemp = params.currentTemperature ?? params.temperature ?? params.temp
    if (rawTemp !== undefined && rawTemp !== 'unavailable') {
      let t = Number(rawTemp)
      if (Number.isFinite(t)) {
        if (Math.abs(t) > 200) t = Math.round(t / 10) / 10
        device.temperatureC = t
        this.live.get(`${device.deviceId}:temp`)?.updateValue?.(t)
        this.live.get(`${device.deviceId}:thmTemp`)?.updateValue?.(t)
        dirty = true
      }
    }
    const rawHum = params.currentHumidity ?? params.humidity
    if (rawHum !== undefined && rawHum !== 'unavailable') {
      let h = Number(rawHum)
      if (Number.isFinite(h)) {
        if (h > 200) h = Math.round(h / 100)
        device.humidityPct = clamp(h, 0, 100)
        this.live.get(`${device.deviceId}:hum`)?.updateValue?.(device.humidityPct)
        dirty = true
      }
    }
    if (params.targetTemp !== undefined && Number.isFinite(Number(params.targetTemp))) {
      device.targetTemperatureC = Number(params.targetTemp)
      this.live.get(`${device.deviceId}:thmTarget`)?.updateValue?.(device.targetTemperatureC)
      dirty = true
    }

    // Contact / Leak / Smoke sensors
    if (kind === 'sensor_contact' && (params.lock !== undefined || params.switch !== undefined || params.action !== undefined)) {
      const open = params.lock === 1 || params.switch === 'on' || params.action === 'open'
      device.contactOpen = open
      this.live.get(`${device.deviceId}:alert`)?.updateValue?.(open ? 1 : 0)
      dirty = true
    }
    if (kind === 'sensor_leak' && params.water !== undefined) {
      device.leakDetected = Number(params.water) === 1
      this.live.get(`${device.deviceId}:alert`)?.updateValue?.(device.leakDetected ? 1 : 0)
      dirty = true
    }
    if (kind === 'sensor_smoke' && (params.smoke !== undefined || params.fire !== undefined)) {
      device.smokeDetected = Number(params.smoke ?? params.fire) === 1
      this.live.get(`${device.deviceId}:alert`)?.updateValue?.(device.smokeDetected ? 1 : 0)
      dirty = true
    }

    // Wireless Button (SNZB-01) & local eWeLink-Remote (R5 / S-Mate via MINIR4 / M5 / NSPanel)
    let rawPress = null
    if (params.key !== undefined && Number.isInteger(Number(params.key))) {
      rawPress = clamp(Number(params.key), 0, 2)
    } else if (typeof params.action === 'string' && (kind === 'remote_button' || params.trigTime !== undefined)) {
      const act = params.action.toLowerCase()
      if (act === 'single') rawPress = 0
      else if (act === 'double') rawPress = 1
      else if (act === 'hold' || act === 'long') rawPress = 2
    }
    if (rawPress !== null && !meta.silentHistory) {
      const pressVal = rawPress // 0=Single, 1=Double, 2=Long
      if (kind === 'remote_button') {
        const seed = `${device.deviceId}BTN`
        this.live.get(`${seed}:btn`)?.updateValue?.(pressVal)
        this.matterBridge.emitButtonPress(seed, pressVal)
      } else {
        // Sub-channel eWeLink-Remote (R5 / S-Mate) bridged locally through MINIR4 / M5!
        const ch = Number.isInteger(Number(params.outlet)) ? Number(params.outlet) + 1 : 1
        const seed = `${device.deviceId}R5_${ch}`
        if (!this.remoteSubButtons.has(seed)) {
          this.remoteSubButtons.add(seed)
          const btnName = `${device.name} Remote ${ch}`
          if (this.isHapActive()) this.bindRemoteButton(device, seed, btnName)
          this.live.get(`${seed}:btn`)?.updateValue?.(pressVal)
          if (this.matterBridge.isActive()) {
            void this.matterBridge.registerRemoteButton(device, seed, btnName)
              .then(() => this.matterBridge.emitButtonPress(seed, pressVal))
          }
        } else {
          this.live.get(`${seed}:btn`)?.updateValue?.(pressVal)
          this.matterBridge.emitButtonPress(seed, pressVal)
        }
      }
      const pressLabel = pressVal === 1 ? 'double_press' : (pressVal === 2 ? 'long_press' : 'single_press')
      this.history.record({
        ts: now,
        deviceId: device.deviceId,
        deviceName: device.name,
        outlet: params.outlet ?? 'button',
        channelName: device.name,
        state: pressLabel,
        direction: 'external',
        source: 'wireless_remote',
        transport: meta.transport || 'lan',
        actor: kind === 'remote_button' ? 'Wireless Button' : 'eWeLink-Remote (R5 / S-Mate)',
        remoteIp: device.ip || null,
        ok: true,
        detail: `${pressLabel.replace('_', ' ')}`,
      })
    }

    if (dirty) {
      this.matterBridge.syncSensorOrExtendedState(device)
    }
    return dirty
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

    if (this.applyExtendedDeviceTelemetryAndState(device, params, meta)) {
      dirty = true
    }

    device.outlets = Array.isArray(device.outlets) ? device.outlets : []
    let sawOff = false
    const reachableNow = this.isDeviceReachable(device)

    if (params.switch !== undefined && params.switch !== '' && params.switch !== 'pause') {
      const value = params.switch === 'on' || params.switch === true
      if (this.recordExternalOutletChange(device, 0, value, meta)) dirty = true
      this.syncAutoOffForOutlet(device, 0, value)
      if (!value) sawOff = true
      if (reachableNow) {
        if (this.isAlwaysOn(device) && !value) {
          this.setChar(`${deviceId}:single`, true)
          this.setChar(`${deviceId}:0`, true)
          this.matterBridge.syncSwitchState(device, 'single', true)
        } else {
          this.setChar(`${deviceId}:single`, value)
          this.setChar(`${deviceId}:0`, value)
          this.matterBridge.syncSwitchState(device, 'single', value)
        }
      }
    }

    if (Array.isArray(params.switches)) {
      const kind = kindOf(device.uiid, device)
      for (const entry of params.switches) {
        if (!Number.isInteger(entry?.outlet)) continue
        if (kind !== 'multi' && entry.outlet > 0) continue
        if (entry.switch !== 'on' && entry.switch !== 'off') continue
        const value = entry.switch === 'on'
        if (this.recordExternalOutletChange(device, entry.outlet, value, meta)) dirty = true
        this.syncAutoOffForOutlet(device, entry.outlet, value)
        if (!value) sawOff = true
        if (reachableNow) {
          const effectiveVal = (this.isAlwaysOn(device) && !value) ? true : value
          this.setChar(`${deviceId}:${entry.outlet}`, effectiveVal)
          this.matterBridge.syncSwitchState(device, entry.outlet, effectiveVal)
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
        this.matterBridge.syncSensorOrExtendedState(device)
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

    const canPrune = meta?.authoritative === true
      && this.config?.syncDeletedDevices !== false
      && (list.length > 0 || this.config?.allowEmptyCloudPrune === true)
    if (canPrune) {
      const cloudIds = new Set(list.map((cloud) => cloud?.deviceid).filter(Boolean))
      const staleIds = new Set()
      for (const dev of this.devices) {
        // Never prune local-only Sonoff DIY devices during a Cloud account sync
        if (dev?.diy) continue
        if (dev?.deviceId && !cloudIds.has(dev.deviceId)) staleIds.add(dev.deviceId)
      }
      for (const acc of this.cached.values()) {
        const ctxId = acc?.context?.deviceId || acc?.context?.eweDeviceId
        const dev = ctxId ? this.deviceById(ctxId) : null
        if (dev?.diy) continue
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
      const kind = kindOf(device.uiid, device)
      if (isSensorOnlyKind(kind) || kind === 'hub') continue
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
    this.history?.flush?.()
    this.frigateMotion?.stop?.()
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
    this.licenseTimer = null
    this.lanHealthTimer = null
    this.cloudSyncTimer = null
    this.cloudControlTimer = null
    for (const id of [...this.offlineConfirms.keys()]) this.cancelOfflineConfirm(id)
    for (const timer of this.alwaysOnTimers.values()) clearTimeout(timer)
    this.alwaysOnTimers.clear()
    for (const timer of this.overloadTimers.values()) clearTimeout(timer)
    this.overloadTimers.clear()
    for (const timer of this.simulationTimers.values()) clearTimeout(timer)
    this.simulationTimers.clear()
    for (const timer of this.autoOffTimers.values()) clearTimeout(timer)
    this.autoOffTimers.clear()
    this.lan?.close?.()
    void this.cloud?.stop?.()
  }
}
