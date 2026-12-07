import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { arch, hostname, platform as osPlatform } from 'node:os'

import { CloudLink } from './cloud.js'
import { kindOf } from './kinds.js'
import { LanControl } from './lan.js'
import {
  authorizeCommand,
  DEFAULT_CHECKOUT_URL,
  defaultLicensePath,
  isValidLicenseKeyFormat,
  keyHashOf,
  purgeLicenseEnvelope,
  readLicenseEnvelope,
  saveLicenseEnvelope,
  syncLicense,
} from './license.js'
import {
  defaultCachePath,
  defaultRegistryPath,
  importFromAccessoryCache,
  loadRegistry,
  mergeCloudDevice,
  sanitizeHapName,
  saveRegistry,
} from './registry.js'

export const PLUGIN_NAME = 'homebridge-ewelink-reach'
export const PLATFORM_NAME = 'eWeLink'
export const PLUGIN_VERSION = '1.0.2'

const SET_BUDGET_MS = 2500
const LAN_WITH_CLOUD_MAX_MS = 1200
const LAN_BACKOFF_AFTER_FAILS = 2
const LAN_BACKOFF_MS = 10 * 60 * 1000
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
    this.lanFailCounts = new Map()
    this.lanBackoffUntil = new Map()
    this._cachedBridgeId = null
    this.highWaterMs = 0
    this.savedHighWaterMs = 0
    this.lastLicenseWarnAt = 0
    this.licenseTimer = null
    this.saveTimer = null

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

  candidateBridgeIds() {
    if (this.runtime.bridgeId) return [String(this.runtime.bridgeId)]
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
    if (this.license?.bridgeId && candidates.includes(this.license.bridgeId)) {
      this._cachedBridgeId = this.license.bridgeId
      return this._cachedBridgeId
    }
    if (this._cachedBridgeId && candidates.includes(this._cachedBridgeId)) {
      return this._cachedBridgeId
    }
    this._cachedBridgeId = candidates[0] || this.computeBridgeFingerprint(hostname(), '')
    return this._cachedBridgeId
  }

  deviceById(deviceId) {
    return this.devices.find((item) => item.deviceId === deviceId) || null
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
        await this.command(liveDevice, outlet, true)
        this.log.info(`${liveDevice.name} auto-restored to ON (Always-On: ${reason})`)
      } catch {
        // Retry once after cooldown if device/network recovers
      }
    }, waitMs)
    timer.unref?.()
    this.alwaysOnTimers.set(deviceId, timer)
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
    this.devices = loadDevices(this.config, {
      storagePath,
      registryPath: this.runtime.registryPath,
      cachePath: this.runtime.cachePath,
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
    if (env.grant?.bridgeId) this.bridgeId()
    this.highWaterMs = Math.max(env.highWaterMs || 0, this.diskHighWaterMs(), Date.now())
    this.savedHighWaterMs = env.highWaterMs || 0

    const configuredLanMs = Number(this.config.lanTimeoutMs)
    const lanTimeoutMs = Math.min(Math.max(configuredLanMs || 1500, 500), SET_BUDGET_MS - 100)

    this.lan = new LanControl({
      timeoutMs: lanTimeoutMs,
      requireCapability: true,
      log: (line) => this.log.info(line),
      onUpdate: (deviceId, params) => this.apply(deviceId, params),
    })
    for (const device of this.devices) this.lan.remember(device)

    if (this.runtime.monitor === false) {
      this.saveSoon()
      return
    }

    await this.lan.startMonitor()
    this.log('LAN monitor up')

    for (const device of this.devices) {
      if (this.isAlwaysOn(device) && this.isDeviceCurrentlyOff(device)) {
        this.scheduleAlwaysOnRestore(device, 'boot check')
      }
    }

    if (this.config.autoDiscoverIps !== false) {
      void this.lan.sweepMissing().catch(() => {})
    }

    this.cloud = new CloudLink({
      username: this.config.username,
      password: this.config.password,
      countryCode: this.config.countryCode,
      httpHost: this.config.httpHost,
      requireCapability: true,
      log: (line) => this.log.warn(line),
      onDevices: (list) => this.mergeCloud(list),
      onUpdate: (deviceId, params) => this.apply(deviceId, params),
    })
    // Cloud is never awaited as a condition of publishing. A dead internet
    // rejects inside start() and the LAN switches stay registered.
    void this.cloud.start().then((up) => {
      if (up && this.config.licenseKey) {
        void this.refreshLicense().catch(() => {})
      }
    })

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

  async refreshLicense() {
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
      this.license = result.grant
      this.highWaterMs = Math.max(this.highWaterMs, Date.now())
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
    if (result.revoked) {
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

  bindSwitch(device, seed, name, outlet) {
    const cleanName = sanitizeHapName(name, device.deviceId)
    const accessory = this.accessory(device, seed, cleanName, this.api.hap.Categories.SWITCH)
    if (!accessory) return
    accessory.context.deviceId = device.deviceId
    accessory.context.outlet = outlet
    const service = accessory.getService(this.api.hap.Service.Switch)
      || accessory.addService(this.api.hap.Service.Switch, cleanName)
    const characteristic = service.getCharacteristic(this.api.hap.Characteristic.On)
    const initial = this.isAlwaysOn(device)
      ? true
      : this.outletBooleanState(device, outlet, characteristic.value)
    characteristic.updateValue?.(initial)
    characteristic.onGet?.(() => Boolean(characteristic.value))
    const deviceId = device.deviceId
    characteristic.onSet(async (value) => {
      const liveDevice = this.deviceById(deviceId) || device
      if (!value && this.isAlwaysOn(liveDevice)) {
        this.log.info(`${liveDevice.name} is locked Always-On; keeping ON`)
        setTimeout(() => characteristic.updateValue?.(true), 120).unref?.()
        try {
          await this.command(liveDevice, outlet, true)
        } catch {
          // Keep HomeKit tile ON and retry on next status event
        }
        return
      }
      await this.command(liveDevice, outlet, Boolean(value))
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
    )
    if (!accessory) return
    const service = accessory.getService(this.api.hap.Service.MotionSensor)
      || accessory.addService(this.api.hap.Service.MotionSensor, cleanName)
    const characteristic = service.getCharacteristic(this.api.hap.Characteristic.MotionDetected)
    characteristic.updateValue?.(Boolean(characteristic.value))
    characteristic.onGet?.(() => Boolean(characteristic.value))
    this.live.set(`${device.deviceId}:motion`, characteristic)
  }

  accessory(device, seed, name, category) {
    const uuid = this.api.hap.uuid.generate(seed)
    let accessory = this.cached.get(uuid)
    if (!accessory) {
      // An existing Home already has its accessories. A device that was never
      // paired, such as a zigbee bridge, must not be added or HomeKit's
      // configuration number changes.
      if (this.adopting) return null
      const cleanName = sanitizeHapName(name, device.deviceId)
      accessory = new this.api.platformAccessory(cleanName, uuid, category)
      accessory.context.deviceId = device.deviceId
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
      this.cached.set(uuid, accessory)
    }
    const info = accessory.getService(this.api.hap.Service.AccessoryInformation)
    if (info) {
      info.setCharacteristic(this.api.hap.Characteristic.Manufacturer, 'eWeLink')
      info.setCharacteristic(this.api.hap.Characteristic.Model, device.model || String(device.uiid))
      if (device.firmware) {
        info.setCharacteristic(this.api.hap.Characteristic.FirmwareRevision, String(device.firmware))
      }
    }
    return accessory
  }

  communicationFailure() {
    const hap = this.api.hap
    return new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  withinBudget(work, deadline, label = 'timeout') {
    const left = deadline - Date.now()
    if (left <= 0) return Promise.reject(Object.assign(this.communicationFailure(), { budgetReason: label }))
    let timer
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(this.communicationFailure(), { budgetReason: label })), left)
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
      }
      this.setChar(`${device.deviceId}:all`, Boolean(on))
      return
    }
    const idx = outlet === 'single' ? 0 : Number(outlet)
    if (Number.isInteger(idx) && idx >= 0) {
      device.outlets[idx] = str
    }
    this.setChar(`${device.deviceId}:${outlet}`, Boolean(on))
    if (outlet === 'single') this.setChar(`${device.deviceId}:0`, Boolean(on))
    if (kindOf(device.uiid) === 'multi') {
      this.setChar(`${device.deviceId}:all`, this.outletBooleanState(device, 'all', false))
    }
  }

  async command(targetDevice, outlet, on) {
    const device = this.deviceById(targetDevice?.deviceId) || targetDevice
    const now = this.now ? this.now() : new Date()
    const capability = this.mintCommandCapability(device.deviceId, now)
    if (!capability) {
      const ts = Date.now()
      if (ts - this.lastLicenseWarnAt > LICENSE_WARN_INTERVAL_MS) {
        this.lastLicenseWarnAt = ts
        this.log.warn(`eWeLink Reach active subscription required. Subscribe ($4/mo) at ${DEFAULT_CHECKOUT_URL}`)
      }
      throw this.communicationFailure()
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

    const sendLan = () => {
      if (outlet === 'all') return this.lan.sendAll(device.deviceId, on, capability)
      if (outlet === 'single') return this.lan.sendSwitch(device.deviceId, 0, on, capability)
      return this.lan.sendSwitch(device.deviceId, outlet, on, capability)
    }

    let lanError = null
    if (hasKnownLan && !lanCoolingDown) {
      try {
        await this.withinBudget(sendLan, lanDeadline, 'LAN timeout')
        this.lanFailCounts.delete(ipKey)
        this.lanBackoffUntil.delete(ipKey)
        this.recordLocalState(device, outlet, on)
        this.log.info(`${device.name} set ${on ? 'on' : 'off'} on LAN`)
        return
      } catch (err) {
        lanError = err
        const fails = (this.lanFailCounts.get(ipKey) || 0) + 1
        this.lanFailCounts.set(ipKey, fails)
        if (fails >= LAN_BACKOFF_AFTER_FAILS) {
          this.lanBackoffUntil.set(ipKey, Date.now() + LAN_BACKOFF_MS)
        }
      }
    }

    if (this.config?.autoDiscoverIps !== false && !lanCoolingDown) {
      this.lan?.reprobeDevice?.(device.deviceId)
    }
    const lanReason = lanCoolingDown
      ? 'AP-isolated LAN backoff'
      : (lanError?.budgetReason || lanError?.message || 'no LAN IP')
    if (!cloudAvailable) {
      this.log.warn(`${device.name} unreachable on LAN (${lanReason}) and cloud is down`)
      throw this.communicationFailure()
    }

    const value = on ? 'on' : 'off'
    const params = outlet === 'single'
      ? { switch: value }
      : {
          switches: outlet === 'all'
            ? Array.from({ length: device.channels || 1 }, (_, index) => ({ switch: value, outlet: index }))
            : [{ switch: value, outlet }],
        }
    try {
      await this.withinBudget(() => this.cloud.updateDevice(device, params, capability), totalDeadline, 'cloud timeout')
    } catch (cloudError) {
      const cloudReason = cloudError?.budgetReason || cloudError?.message || 'cloud timeout'
      this.log.warn(`${device.name} command failed (LAN: ${lanReason}, Cloud: ${cloudReason})`)
      throw this.communicationFailure()
    }
    this.recordLocalState(device, outlet, on)
    if (lanError) {
      this.log.warn(`${device.name} LAN missed (${lanReason}), cloud accepted`)
    } else {
      this.log.info(`${device.name} set ${on ? 'on' : 'off'} via Cloud`)
    }
  }

  apply(deviceId, params) {
    const device = this.deviceById(deviceId)
    if (!device || !params) return
    if (params.ip && params.ip !== device.ip) {
      device.ip = params.ip
      this.lan?.remember(device)
      this.saveSoon()
    }
    device.outlets = Array.isArray(device.outlets) ? device.outlets : []
    let sawOff = false
    if (params.switch !== undefined && params.switch !== '') {
      const value = params.switch === 'on' || params.switch === true
      device.outlets[0] = value ? 'on' : 'off'
      if (!value) sawOff = true
      if (this.isAlwaysOn(device) && !value) {
        this.setChar(`${deviceId}:single`, true)
        this.setChar(`${deviceId}:0`, true)
      } else {
        this.setChar(`${deviceId}:single`, value)
        this.setChar(`${deviceId}:0`, value)
      }
    }
    if (Array.isArray(params.switches)) {
      const kind = kindOf(device.uiid)
      for (const entry of params.switches) {
        if (!Number.isInteger(entry?.outlet)) continue
        if (kind !== 'multi' && entry.outlet > 0) continue
        const value = entry.switch === 'on'
        device.outlets[entry.outlet] = value ? 'on' : 'off'
        if (!value) sawOff = true
        if (this.isAlwaysOn(device) && !value) {
          this.setChar(`${deviceId}:${entry.outlet}`, true)
        } else {
          this.setChar(`${deviceId}:${entry.outlet}`, value)
        }
      }
      if (kind === 'multi') {
        const anyOn = this.isAlwaysOn(device) ? true : this.outletBooleanState(device, 'all', false)
        this.setChar(`${deviceId}:all`, anyOn)
      }
    }
    if (params.motion !== undefined) {
      this.setChar(`${deviceId}:motion`, params.motion === 1)
    }
    if (sawOff && this.isAlwaysOn(device)) {
      this.scheduleAlwaysOnRestore(device, 'external off event')
    }
  }

  setChar(key, value) {
    const characteristic = this.live.get(key)
    if (!characteristic) return
    if (characteristic.value === value && !characteristic.statusCode) return
    characteristic.updateValue(value)
  }

  mergeCloud(list) {
    const byId = new Map(this.devices.map((device) => [device.deviceId, device]))
    for (const cloud of list) {
      const existing = byId.get(cloud.deviceid)
      const local = existing || {
        deviceId: cloud.deviceid,
        name: cloud.name,
        channels: 1,
        names: {},
        outlets: [],
      }
      const merged = mergeCloudDevice(local, cloud)
      if (existing) {
        Object.assign(existing, merged)
        this.lan?.remember(existing)
        if (cloud.params) this.apply(cloud.deviceid, cloud.params)
        if (this.isAlwaysOn(existing) && this.isDeviceCurrentlyOff(existing)) {
          this.scheduleAlwaysOnRestore(existing, 'cloud state sync')
        }
      } else {
        byId.set(cloud.deviceid, merged)
        this.lan?.remember(merged)
        this.devices.push(merged)
        this.publish(merged)
        if (cloud.params) this.apply(cloud.deviceid, cloud.params)
        if (this.isAlwaysOn(merged) && this.isDeviceCurrentlyOff(merged)) {
          this.scheduleAlwaysOnRestore(merged, 'cloud state sync')
        }
      }
    }
    this.saveSoon()
  }

  saveSoon() {
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      try {
        saveRegistry(this.registryFilePath(), this.devices)
      } catch (error) {
        this.log.warn(`registry not saved: ${error.message}`)
      }
    }, 1000)
    this.saveTimer.unref?.()
  }

  shutdown() {
    clearTimeout(this.saveTimer)
    clearInterval(this.licenseTimer)
    for (const timer of this.alwaysOnTimers.values()) clearTimeout(timer)
    this.alwaysOnTimers.clear()
    this.lan?.close?.()
    this.cloud?.stop?.()
  }
}
