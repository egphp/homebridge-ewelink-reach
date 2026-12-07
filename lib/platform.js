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
export const PLUGIN_VERSION = '1.0.1'

const SET_BUDGET_MS = 2500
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

  bridgeId() {
    if (this.runtime.bridgeId) return String(this.runtime.bridgeId)
    const fingerprint = createHash('sha256')
      .update([
        hostname(),
        arch(),
        osPlatform(),
        this.storagePath() || '',
        this.config?._bridge?.username || '',
      ].join('|'), 'utf8')
      .digest('hex')
      .slice(0, 24)
      .toUpperCase()
    return `HB-${fingerprint}`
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
    this.highWaterMs = Math.max(env.highWaterMs || 0, this.diskHighWaterMs(), Date.now())
    this.savedHighWaterMs = env.highWaterMs || 0

    const lanTimeoutMs = Math.min(Math.max(Number(this.config.lanTimeoutMs) || 2000, 500), SET_BUDGET_MS)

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

  bindSwitch(device, seed, name, outlet) {
    const cleanName = sanitizeHapName(name, device.deviceId)
    const accessory = this.accessory(device, seed, cleanName, this.api.hap.Categories.SWITCH)
    if (!accessory) return
    accessory.context.deviceId = device.deviceId
    accessory.context.outlet = outlet
    const service = accessory.getService(this.api.hap.Service.Switch)
      || accessory.addService(this.api.hap.Service.Switch, cleanName)
    const characteristic = service.getCharacteristic(this.api.hap.Characteristic.On)
    characteristic.onSet(async (value) => {
      await this.command(device, outlet, value)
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
    this.live.set(`${device.deviceId}:motion`, service.getCharacteristic(this.api.hap.Characteristic.MotionDetected))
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

  withinBudget(work, deadline) {
    const left = deadline - Date.now()
    if (left <= 0) return Promise.reject(this.communicationFailure())
    let timer
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(this.communicationFailure()), left)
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

    return authorizeCommand(env.grant, deviceId, now, {
      highWaterMs: Math.max(env.highWaterMs || 0, this.highWaterMs),
      diskMtimeMs: this.diskHighWaterMs(),
      publicKeyPem: this.runtime.publicKeyPem,
      expectedBridgeId: this.bridgeId(),
      expectedKeyHash: keyHashOf(licenseKey),
    })
  }

  async command(device, outlet, on) {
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
    const deadline = Date.now() + SET_BUDGET_MS
    const sendLan = () => {
      if (outlet === 'all') return this.lan.sendAll(device.deviceId, on, capability)
      if (outlet === 'single') return this.lan.sendSwitch(device.deviceId, 0, on, capability)
      return this.lan.sendSwitch(device.deviceId, outlet, on, capability)
    }
    try {
      await this.withinBudget(sendLan, deadline)
      this.log.info(`${device.name} set ${on ? 'on' : 'off'} on LAN`)
    } catch (lanError) {
      if (this.config?.autoDiscoverIps !== false) {
        this.lan?.reprobeDevice?.(device.deviceId)
      }
      if (!this.cloud?.up) throw this.communicationFailure()
      const value = on ? 'on' : 'off'
      const params = outlet === 'single'
        ? { switch: value }
        : {
            switches: outlet === 'all'
              ? Array.from({ length: device.channels || 1 }, (_, index) => ({ switch: value, outlet: index }))
              : [{ switch: value, outlet }],
          }
      try {
        await this.withinBudget(() => this.cloud.updateDevice(device, params, capability), deadline)
      } catch {
        throw this.communicationFailure()
      }
      this.log.warn(`${device.name} LAN missed, cloud accepted: ${lanError.message}`)
    }
  }

  apply(deviceId, params) {
    const device = this.devices.find((item) => item.deviceId === deviceId)
    if (!device) return
    if (params.ip && params.ip !== device.ip) {
      device.ip = params.ip
      this.lan?.remember(device)
      this.saveSoon()
    }
    if (params.switch) {
      const value = params.switch === 'on' || params.switch === true
      device.outlets[0] = value ? 'on' : 'off'
      this.setChar(`${deviceId}:single`, value)
      this.setChar(`${deviceId}:0`, value)
    }
    if (Array.isArray(params.switches)) {
      for (const entry of params.switches) {
        const value = entry.switch === 'on'
        device.outlets[entry.outlet] = value ? 'on' : 'off'
        this.setChar(`${deviceId}:${entry.outlet}`, value)
      }
    }
    if (params.motion !== undefined) {
      this.setChar(`${deviceId}:motion`, params.motion === 1)
    }
  }

  setChar(key, value) {
    const characteristic = this.live.get(key)
    if (!characteristic || characteristic.value === value) return
    characteristic.updateValue(value)
  }

  mergeCloud(list) {
    const byId = new Map(this.devices.map((device) => [device.deviceId, device]))
    for (const cloud of list) {
      const local = byId.get(cloud.deviceid) || {
        deviceId: cloud.deviceid,
        name: cloud.name,
        channels: 1,
        names: {},
        outlets: [],
      }
      const merged = mergeCloudDevice(local, cloud)
      byId.set(cloud.deviceid, merged)
      this.lan?.remember(merged)
      if (!this.devices.includes(merged) && !this.devices.some((device) => device.deviceId === merged.deviceId)) {
        this.devices.push(merged)
        this.publish(merged)
      } else {
        const index = this.devices.findIndex((device) => device.deviceId === merged.deviceId)
        if (index >= 0) this.devices[index] = merged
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
    this.lan?.close?.()
    this.cloud?.stop?.()
  }
}
