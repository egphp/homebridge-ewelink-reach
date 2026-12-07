import { CloudLink } from './cloud.js'
import { kindOf } from './kinds.js'
import { LanControl } from './lan.js'
import { controlAllowed, defaultLicensePath, readLicense } from './license.js'
import {
  defaultCachePath,
  defaultRegistryPath,
  importFromAccessoryCache,
  loadRegistry,
  mergeCloudDevice,
  saveRegistry,
} from './registry.js'

const PLUGIN = 'homebridge-ewelink-local'
const PLATFORM = 'eWeLink'
const SET_BUDGET_MS = 2500

export function loadDevices(config = {}, io = {}) {
  const read = io.loadRegistry || loadRegistry
  const pull = io.importFromAccessoryCache || importFromAccessoryCache
  const write = io.saveRegistry || saveRegistry
  const path = config.registryPath || defaultRegistryPath()
  let devices = read(path)
  if (devices.length === 0) {
    devices = pull(config.cachePath || defaultCachePath())
    if (devices.length > 0) write(path, devices)
  }
  for (const [deviceId, ip] of Object.entries(config.ipMap || {})) {
    const device = devices.find((item) => item.deviceId === deviceId)
    if (device && ip) device.ip = ip
  }
  return devices
}

export default class Platform {
  constructor(log, config, api) {
    this.log = log
    this.config = config
    this.api = api
    this.cached = new Map()
    this.live = new Map()
    if (!config || !api) return
    this.api.on('didFinishLaunching', () => {
      this.boot().catch((error) => {
        this.log.error(`boot error, bridge stays up: ${error.message}`)
      })
    })
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory)
  }

  async boot() {
    this.devices = loadDevices(this.config)
    this.adopting = this.cached.size > 0
    this.log(`local registry has ${this.devices.length} devices`)
    for (const device of this.devices) this.publish(device)
    this.license = readLicense(this.config.licensePath ?? defaultLicensePath())

    if (this.config.monitor === false) {
      this.lan = new LanControl({
        log: (line) => this.log.info(line),
        onUpdate: (deviceId, params) => this.apply(deviceId, params),
      })
      for (const device of this.devices) this.lan.remember(device)
      this.saveSoon()
      return
    }

    this.lan = new LanControl({
      log: (line) => this.log.info(line),
      onUpdate: (deviceId, params) => this.apply(deviceId, params),
    })
    for (const device of this.devices) this.lan.remember(device)
    await this.lan.startMonitor()
    this.log('LAN monitor up')

    this.cloud = new CloudLink({
      username: this.config.username,
      password: this.config.password,
      countryCode: this.config.countryCode,
      httpHost: this.config.httpHost,
      log: (line) => this.log.warn(line),
      onDevices: (list) => this.mergeCloud(list),
      onUpdate: (deviceId, params) => this.apply(deviceId, params),
    })
    // Cloud is never awaited as a condition of publishing. A dead internet
    // rejects inside start() and the LAN switches stay registered.
    void this.cloud.start()
    this.saveSoon()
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
    const accessory = this.accessory(device, seed, name, this.api.hap.Categories.SWITCH)
    if (!accessory) return
    accessory.context.deviceId = device.deviceId
    accessory.context.outlet = outlet
    const service = accessory.getService(this.api.hap.Service.Switch)
      || accessory.addService(this.api.hap.Service.Switch, name)
    const characteristic = service.getCharacteristic(this.api.hap.Characteristic.On)
    characteristic.onSet(async (value) => {
      await this.command(device, outlet, value)
    })
    this.live.set(`${device.deviceId}:${outlet}`, characteristic)
  }

  bindMotion(device) {
    const accessory = this.accessory(
      device,
      `${device.deviceId}SWX`,
      device.name,
      this.api.hap.Categories.SENSOR,
    )
    if (!accessory) return
    const service = accessory.getService(this.api.hap.Service.MotionSensor)
      || accessory.addService(this.api.hap.Service.MotionSensor, device.name)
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
      accessory = new this.api.platformAccessory(name, uuid, category)
      accessory.context.deviceId = device.deviceId
      this.api.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory])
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

  async command(device, outlet, on) {
    const license = this.license !== undefined
      ? this.license
      : readLicense(this.config?.licensePath ?? defaultLicensePath())
    if (!controlAllowed(license, this.now ? this.now() : new Date())) {
      throw this.communicationFailure()
    }
    const deadline = Date.now() + SET_BUDGET_MS
    const sendLan = () => {
      if (outlet === 'all') return this.lan.sendAll(device.deviceId, on)
      if (outlet === 'single') return this.lan.sendSwitch(device.deviceId, 0, on)
      return this.lan.sendSwitch(device.deviceId, outlet, on)
    }
    try {
      await this.withinBudget(sendLan, deadline)
      this.log.info(`${device.name} set ${on ? 'on' : 'off'} on LAN`)
    } catch (lanError) {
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
        await this.withinBudget(() => this.cloud.updateDevice(device, params), deadline)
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
        saveRegistry(this.config.registryPath || defaultRegistryPath(), this.devices)
      } catch (error) {
        this.log.warn(`registry not saved: ${error.message}`)
      }
    }, 1000)
    this.saveTimer.unref?.()
  }
}
