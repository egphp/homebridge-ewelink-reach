// Official Homebridge v2.0+ / v2.5+ Native Matter Bridge Adapter (`supports-matter`).
// Uses `api.matter` dynamically with zero static imports of `'homebridge/matter'` so
// Homebridge 1.8.x and HAP-only bridges pay zero startup time and zero extra RAM.
// Supports Matter 1.3 ElectricalPowerMeasurement (mW, mV, mA) & throttled
// ElectricalEnergyMeasurement (cumulative mWh), lights, fans, covers, thermostats,
// sensors, valves, locks, and GenericSwitch wireless remotes (SNZB-01 / R5 / S-Mate).

import {
  clamp,
  hueDegToMatter,
  matterLevelToPercent,
  matterToHueDeg,
  matterToSatPct,
  percentToMatterLevel,
  satPctToMatter,
} from './color-utils.js'
import { hasPowerTelemetryUiid, kindOf } from './kinds.js'
import { sanitizeHapName } from './registry.js'

const ENERGY_PUSH_MIN_INTERVAL_MS = 30 * 1000

export class MatterBridgeAdapter {
  constructor({ api, pluginName, platformName, log, platform }) {
    this.api = api
    this.pluginName = pluginName
    this.platformName = platformName
    this.log = log
    this.platform = platform
    this.cached = new Map()
    this.registered = new Map()
    this.seedToUuid = new Map()
    this.lastEnergyPushAt = new Map()
  }

  isActive() {
    if (this.platform?.config?.enableMatter === false) return false
    if (!this.api?.matter?.deviceTypes) return false
    if (typeof this.api.isMatterEnabled === 'function' && !this.api.isMatterEnabled()) return false
    if (typeof this.api.isMatterExternalsOnly === 'function' && this.api.isMatterExternalsOnly()) return false
    return true
  }

  captureCached(accessory) {
    if (!accessory?.UUID) return
    this.cached.set(accessory.UUID, {
      UUID: accessory.UUID,
      displayName: accessory.displayName,
      context: accessory.context && typeof accessory.context === 'object' ? { ...accessory.context } : {},
      raw: accessory,
    })
  }

  uuidForSeed(seed) {
    const gen = this.api?.matter?.uuid?.generate || this.api?.hap?.uuid?.generate
    return gen ? gen(`matter:${seed}`) : `matter-${seed}`
  }

  matterFailure(message = 'Device unreachable') {
    const FailureCtor = this.api?.matter?.status?.Failure
    return FailureCtor ? new FailureCtor(message) : new Error(message)
  }

  powerClustersFor(device) {
    const tel = device?.telemetry
    const hasMeter = Boolean(tel && (tel.powerW !== null || tel.voltageV !== null || tel.currentA !== null))
      || hasPowerTelemetryUiid(device?.uiid)
    if (!hasMeter) return {}
    const activePower = typeof tel?.powerW === 'number' ? Math.round(tel.powerW * 1000) : 0
    const voltage = typeof tel?.voltageV === 'number' ? Math.round(tel.voltageV * 1000) : null
    const activeCurrent = typeof tel?.currentA === 'number' ? Math.round(tel.currentA * 1000) : null
    const energyMwh = typeof tel?.totalWh === 'number' ? Math.max(0, Math.round(tel.totalWh * 1000)) : 0
    return {
      electricalPowerMeasurement: {
        activePower,
        voltage,
        activeCurrent,
      },
      electricalEnergyMeasurement: {
        cumulativeEnergyImported: { energy: energyMwh },
      },
    }
  }

  async publishDevice(device) {
    if (!this.isActive() || !device) return
    const kind = kindOf(device.uiid, device)
    if (kind === 'hub') return

    if (kind === 'multi') {
      const count = Math.max(device.channels || 1, 1)
      for (let index = 1; index <= count; index += 1) {
        const name = device.names?.[String(index)] || `${device.name} ${index}`
        const role = this.platform.roleForDevice(device, index - 1)
        await this.registerSwitchLike(device, `${device.deviceId}SW${index}`, name, index - 1, role)
      }
      return
    }

    if (kind === 'dimmer' || kind === 'light_cct' || kind === 'light_rgb') {
      await this.registerLight(device, `${device.deviceId}SWX`, device.name, kind)
      return
    }

    if (kind === 'fan') {
      await this.registerFan(device, `${device.deviceId}FAN`, device.name)
      await this.registerSwitchLike(device, `${device.deviceId}SW1`, `${device.name} Light`, 0, 'light')
      return
    }

    if (kind === 'cover') {
      await this.registerCover(device, `${device.deviceId}COV`, device.name)
      return
    }

    if (kind === 'thermostat') {
      await this.registerThermostat(device, `${device.deviceId}THM`, device.name)
      return
    }

    if (kind === 'motion') {
      await this.registerMotion(device, `${device.deviceId}SWX`, device.name)
      return
    }

    if (kind === 'sensor_th') {
      await this.registerTempHumidity(device)
      return
    }

    if (kind === 'sensor_contact' || kind === 'sensor_leak' || kind === 'sensor_smoke') {
      await this.registerBinaryAlertSensor(device, `${device.deviceId}SNS`, device.name, kind)
      return
    }

    if (kind === 'remote_button') {
      await this.registerRemoteButton(device, `${device.deviceId}BTN`, device.name)
      return
    }

    const outlet = kind === 'single' ? 'single' : 0
    const role = this.platform.roleForDevice(device, 0)
    await this.registerSwitchLike(device, `${device.deviceId}SWX`, device.name, outlet, role)
  }

  buildBaseMeta(device, seed, name, deviceType) {
    const UUID = this.uuidForSeed(seed)
    const cached = this.cached.get(UUID)
    const cleanName = sanitizeHapName(name, device.deviceId || 'Switch')
    this.seedToUuid.set(seed, UUID)
    return {
      UUID,
      displayName: cleanName,
      deviceType,
      serialNumber: String(seed || device.deviceId || UUID),
      manufacturer: 'eWeLink',
      model: String(device.model || `UIID-${device.uiid || 1}`),
      ...(device.firmware ? { firmwareRevision: String(device.firmware) } : {}),
      context: {
        ...(cached?.context || {}),
        deviceId: device.deviceId,
        seed,
      },
    }
  }

  async commitAccessory(acc, initialPushes = []) {
    if (!this.isActive() || !acc?.UUID || !acc.deviceType) return
    try {
      await this.api.matter.registerPlatformAccessories(this.pluginName, this.platformName, [acc])
      this.registered.set(acc.UUID, acc)
      for (const [cluster, attrs] of initialPushes) {
        await this.api.matter.updateAccessoryState(acc.UUID, cluster, attrs).catch(() => {})
      }
    } catch (err) {
      this.log?.warn?.(`Matter accessory registration skipped for ${acc.displayName}: ${err?.message || err}`)
    }
  }

  async registerSwitchLike(device, seed, name, outlet, role = 'switch') {
    const dt = this.api.matter.deviceTypes
    const isOn = this.platform.isAlwaysOn(device)
      ? true
      : this.platform.outletBooleanState(device, outlet, false)
    const deviceId = device.deviceId
    const origin = { direction: 'internal', source: 'matter', actor: 'Matter Controller' }

    if (role === 'valve' && dt.WaterValve) {
      const stateVal = isOn ? 1 : 0
      const acc = {
        ...this.buildBaseMeta(device, seed, name, dt.WaterValve),
        clusters: {
          valveConfigurationAndControl: { currentState: stateVal, targetState: stateVal },
        },
        handlers: {
          valveConfigurationAndControl: {
            open: async () => {
              const live = this.platform.deviceById(deviceId) || device
              await this.platform.command(live, outlet, true, origin).catch(() => { throw this.matterFailure() })
            },
            close: async () => {
              const live = this.platform.deviceById(deviceId) || device
              await this.platform.command(live, outlet, false, origin).catch(() => { throw this.matterFailure() })
            },
          },
        },
      }
      await this.commitAccessory(acc, [['valveConfigurationAndControl', { currentState: stateVal, targetState: stateVal }]])
      return
    }

    if (role === 'lock' && dt.DoorLock) {
      // LockState: 1 = Locked (relay off/norm), 2 = Unlocked (relay on)
      const lockState = isOn ? 2 : 1
      const acc = {
        ...this.buildBaseMeta(device, seed, name, dt.DoorLock),
        clusters: { doorLock: { lockState } },
        handlers: {
          doorLock: {
            lockDoor: async () => {
              const live = this.platform.deviceById(deviceId) || device
              await this.platform.command(live, outlet, false, origin).catch(() => { throw this.matterFailure() })
            },
            unlockDoor: async () => {
              const live = this.platform.deviceById(deviceId) || device
              await this.platform.command(live, outlet, true, origin).catch(() => { throw this.matterFailure() })
            },
          },
        },
      }
      await this.commitAccessory(acc, [['doorLock', { lockState }]])
      return
    }

    const hasMeter = outlet === 'single' || outlet === 0
      ? (hasPowerTelemetryUiid(device.uiid) || Boolean(device.telemetry))
      : false
    const powerClusters = hasMeter ? this.powerClustersFor(device) : {}
    const deviceType = role === 'light' || this.platform.isLightDevice(device)
      ? (dt.OnOffLight || dt.OnOffSwitch)
      : ((role === 'outlet' || hasMeter) ? (dt.OnOffOutlet || dt.OnOffSwitch) : dt.OnOffSwitch)

    const acc = {
      ...this.buildBaseMeta(device, seed, name, deviceType),
      clusters: {
        onOff: { onOff: isOn },
        ...powerClusters,
      },
      handlers: {
        onOff: {
          on: async () => {
            const live = this.platform.deviceById(deviceId) || device
            await this.platform.command(live, outlet, true, origin).catch(() => { throw this.matterFailure() })
          },
          off: async () => {
            const live = this.platform.deviceById(deviceId) || device
            if (this.platform.isAlwaysOn(live)) {
              setTimeout(() => this.syncSwitchState(live, outlet, true), 100).unref?.()
              return
            }
            await this.platform.command(live, outlet, false, origin).catch(() => { throw this.matterFailure() })
          },
        },
      },
    }
    const pushes = [['onOff', { onOff: isOn }]]
    if (powerClusters.electricalPowerMeasurement) {
      pushes.push(['electricalPowerMeasurement', powerClusters.electricalPowerMeasurement])
    }
    await this.commitAccessory(acc, pushes)
  }

  async registerLight(device, seed, name, kind) {
    const dt = this.api.matter.deviceTypes
    const isOn = this.platform.outletBooleanState(device, 'single', false)
    const level = percentToMatterLevel(device.brightness ?? 100)
    const mireds = clamp(device.colorTempMireds ?? 250, 140, 500)
    const hue = hueDegToMatter(device.hue ?? 0)
    const sat = satPctToMatter(device.saturation ?? 0)
    const deviceId = device.deviceId
    const origin = { direction: 'internal', source: 'matter', actor: 'Matter Controller' }

    const deviceType = kind === 'light_rgb'
      ? (dt.ExtendedColorLight || dt.DimmableLight)
      : (kind === 'light_cct' ? (dt.ColorTemperatureLight || dt.DimmableLight) : dt.DimmableLight)

    const clusters = {
      onOff: { onOff: isOn },
      levelControl: { currentLevel: level, minLevel: 1, maxLevel: 254 },
    }
    const handlers = {
      onOff: {
        on: async () => {
          const live = this.platform.deviceById(deviceId) || device
          await this.platform.command(live, 'single', true, origin).catch(() => { throw this.matterFailure() })
        },
        off: async () => {
          const live = this.platform.deviceById(deviceId) || device
          await this.platform.command(live, 'single', false, origin).catch(() => { throw this.matterFailure() })
        },
      },
      levelControl: {
        moveToLevel: async (args) => {
          const live = this.platform.deviceById(deviceId) || device
          await this.platform.setLightBrightness(live, matterLevelToPercent(args?.level ?? 254), origin)
            .catch(() => { throw this.matterFailure() })
        },
        moveToLevelWithOnOff: async (args) => {
          const live = this.platform.deviceById(deviceId) || device
          const raw = Number(args?.level ?? 254)
          if (raw <= 1) {
            await this.platform.command(live, 'single', false, origin).catch(() => { throw this.matterFailure() })
          } else {
            await this.platform.setLightBrightness(live, matterLevelToPercent(raw), origin)
              .catch(() => { throw this.matterFailure() })
          }
        },
      },
    }

    if (kind === 'light_cct' || kind === 'light_rgb') {
      clusters.colorControl = kind === 'light_rgb'
        ? {
            colorTemperatureMireds: mireds,
            colorTempPhysicalMinMireds: 140,
            colorTempPhysicalMaxMireds: 500,
            currentHue: hue,
            currentSaturation: sat,
          }
        : {
            colorTemperatureMireds: mireds,
            colorTempPhysicalMinMireds: 140,
            colorTempPhysicalMaxMireds: 500,
          }
      handlers.colorControl = {
        moveToColorTemperatureLogic: async ({ colorTemperatureMireds }) => {
          const live = this.platform.deviceById(deviceId) || device
          await this.platform.setLightColorTemp(live, colorTemperatureMireds, origin)
            .catch(() => { throw this.matterFailure() })
        },
        ...(kind === 'light_rgb' ? {
          moveToHueAndSaturationLogic: async ({ hue: mHue, saturation: mSat }) => {
            const live = this.platform.deviceById(deviceId) || device
            await this.platform.setLightHsv(live, matterToHueDeg(mHue), matterToSatPct(mSat), origin)
              .catch(() => { throw this.matterFailure() })
          },
        } : {}),
      }
    }

    const acc = {
      ...this.buildBaseMeta(device, seed, name, deviceType),
      clusters,
      handlers,
    }
    await this.commitAccessory(acc, [['onOff', { onOff: isOn }], ['levelControl', { currentLevel: level }]])
  }

  async registerFan(device, seed, name) {
    const dt = this.api.matter.deviceTypes
    if (!dt.Fan) return
    const speedPct = clamp(device.fanSpeedPct ?? 0, 0, 100)
    const fanMode = speedPct === 0 ? 0 : (speedPct <= 34 ? 1 : (speedPct <= 67 ? 2 : 3))
    const deviceId = device.deviceId
    const origin = { direction: 'internal', source: 'matter', actor: 'Matter Controller' }

    const acc = {
      ...this.buildBaseMeta(device, seed, name, dt.Fan),
      clusters: {
        fanControl: {
          fanMode,
          fanModeSequence: 2,
          percentSetting: speedPct,
          percentCurrent: speedPct,
        },
      },
      handlers: {
        fanControl: {
          fanModeChange: async ({ fanMode: nextMode }) => {
            const live = this.platform.deviceById(deviceId) || device
            const pct = nextMode === 0 ? 0 : (nextMode === 1 ? 33 : (nextMode === 2 ? 66 : 100))
            await this.platform.setFanSpeed(live, pct, origin).catch(() => { throw this.matterFailure() })
          },
          percentSettingChange: async ({ percentSetting }) => {
            const live = this.platform.deviceById(deviceId) || device
            await this.platform.setFanSpeed(live, Number(percentSetting) || 0, origin)
              .catch(() => { throw this.matterFailure() })
          },
        },
      },
    }
    await this.commitAccessory(acc, [['fanControl', { fanMode, percentSetting: speedPct, percentCurrent: speedPct }]])
  }

  async registerCover(device, seed, name) {
    const dt = this.api.matter.deviceTypes
    if (!dt.WindowCovering) return
    // Matter WindowCovering lift: 0 = 100% open, 10000 = 100% closed
    const openPct = clamp(device.coverPosition ?? 0, 0, 100)
    const lift100ths = Math.round((100 - openPct) * 100)
    const deviceId = device.deviceId
    const origin = { direction: 'internal', source: 'matter', actor: 'Matter Controller' }

    const acc = {
      ...this.buildBaseMeta(device, seed, name, dt.WindowCovering),
      clusters: {
        windowCovering: {
          currentPositionLiftPercent100ths: lift100ths,
          targetPositionLiftPercent100ths: lift100ths,
          operationalStatus: { global: 0, lift: 0, tilt: 0 },
        },
      },
      handlers: {
        windowCovering: {
          upOrOpen: async () => {
            const live = this.platform.deviceById(deviceId) || device
            await this.platform.setCoverPosition(live, 100, origin).catch(() => { throw this.matterFailure() })
          },
          downOrClose: async () => {
            const live = this.platform.deviceById(deviceId) || device
            await this.platform.setCoverPosition(live, 0, origin).catch(() => { throw this.matterFailure() })
          },
          stopMotion: async () => {
            const live = this.platform.deviceById(deviceId) || device
            await this.platform.stopCover(live, origin).catch(() => {})
          },
          goToLiftPercentage: async (args) => {
            const live = this.platform.deviceById(deviceId) || device
            const target100ths = clamp(args?.liftPercent100thsValue ?? 0, 0, 10000)
            const targetOpenPct = Math.round(100 - target100ths / 100)
            await this.platform.setCoverPosition(live, targetOpenPct, origin).catch(() => { throw this.matterFailure() })
          },
        },
      },
    }
    await this.commitAccessory(acc, [['windowCovering', {
      currentPositionLiftPercent100ths: lift100ths,
      targetPositionLiftPercent100ths: lift100ths,
    }]])
  }

  async registerThermostat(device, seed, name) {
    const dt = this.api.matter.deviceTypes
    if (!dt.Thermostat) return
    const tempC = clamp(device.temperatureC ?? 22, -40, 100)
    const targetC = clamp(device.targetTemperatureC ?? 22, 5, 45)
    const isOn = this.platform.outletBooleanState(device, 'single', false)
    const deviceId = device.deviceId
    const origin = { direction: 'internal', source: 'matter', actor: 'Matter Controller' }

    const acc = {
      ...this.buildBaseMeta(device, seed, name, dt.Thermostat),
      clusters: {
        thermostat: {
          localTemperature: Math.round(tempC * 100),
          occupiedHeatingSetpoint: Math.round(targetC * 100),
          systemMode: isOn ? 4 : 0, // 4 = Heat, 0 = Off
        },
      },
      handlers: {
        thermostat: {
          systemModeChange: async ({ systemMode }) => {
            const live = this.platform.deviceById(deviceId) || device
            await this.platform.command(live, 'single', Number(systemMode) !== 0, origin)
              .catch(() => { throw this.matterFailure() })
          },
          occupiedHeatingSetpointChange: async ({ occupiedHeatingSetpoint }) => {
            const live = this.platform.deviceById(deviceId) || device
            await this.platform.setThermostatTarget(live, Number(occupiedHeatingSetpoint) / 100, origin)
              .catch(() => { throw this.matterFailure() })
          },
        },
      },
    }
    await this.commitAccessory(acc, [['thermostat', {
      localTemperature: Math.round(tempC * 100),
      occupiedHeatingSetpoint: Math.round(targetC * 100),
      systemMode: isOn ? 4 : 0,
    }]])
  }

  async registerMotion(device, seed, name) {
    const dt = this.api.matter.deviceTypes
    if (!dt.MotionSensor) return
    const occupied = Boolean(this.platform.motionStates.get(device.deviceId))
    const acc = {
      ...this.buildBaseMeta(device, seed, name, dt.MotionSensor),
      clusters: {
        occupancySensing: { occupancy: { occupied } },
      },
    }
    await this.commitAccessory(acc, [['occupancySensing', { occupancy: { occupied } }]])
  }

  async registerTempHumidity(device) {
    const dt = this.api.matter.deviceTypes
    if (dt.TemperatureSensor) {
      const val = Math.round(clamp(device.temperatureC ?? 20, -40, 100) * 100)
      const accT = {
        ...this.buildBaseMeta(device, `${device.deviceId}TMP`, `${device.name} Temperature`, dt.TemperatureSensor),
        clusters: { temperatureMeasurement: { measuredValue: val } },
      }
      await this.commitAccessory(accT, [['temperatureMeasurement', { measuredValue: val }]])
    }
    if (dt.HumiditySensor && typeof device.humidityPct === 'number') {
      const hum = Math.round(clamp(device.humidityPct, 0, 100) * 100)
      const accH = {
        ...this.buildBaseMeta(device, `${device.deviceId}HUM`, `${device.name} Humidity`, dt.HumiditySensor),
        clusters: { relativeHumidityMeasurement: { measuredValue: hum } },
      }
      await this.commitAccessory(accH, [['relativeHumidityMeasurement', { measuredValue: hum }]])
    }
  }

  async registerBinaryAlertSensor(device, seed, name, kind) {
    const dt = this.api.matter.deviceTypes
    if (kind === 'sensor_contact' && dt.ContactSensor) {
      // Matter ContactSensor BooleanState: true = closed (contact), false = open
      const closed = !device.contactOpen
      const acc = {
        ...this.buildBaseMeta(device, seed, name, dt.ContactSensor),
        clusters: { booleanState: { stateValue: closed } },
      }
      await this.commitAccessory(acc, [['booleanState', { stateValue: closed }]])
      return
    }
    if (kind === 'sensor_leak' && dt.LeakSensor) {
      const leak = Boolean(device.leakDetected)
      const acc = {
        ...this.buildBaseMeta(device, seed, name, dt.LeakSensor),
        clusters: { booleanState: { stateValue: leak } },
      }
      await this.commitAccessory(acc, [['booleanState', { stateValue: leak }]])
      return
    }
    if (kind === 'sensor_smoke' && dt.SmokeSensor) {
      const smokeState = device.smokeDetected ? 2 : 0
      const batPct = clamp(device.batteryPct ?? 100, 0, 100)
      const acc = {
        ...this.buildBaseMeta(device, seed, name, dt.SmokeSensor),
        clusters: {
          smokeCoAlarm: { smokeState },
          powerSource: {
            status: 1,
            order: 0,
            description: 'Battery',
            batPercentRemaining: Math.round(batPct * 2),
            batChargeLevel: batPct < 15 ? 2 : 0,
          },
        },
      }
      await this.commitAccessory(acc, [['smokeCoAlarm', { smokeState }]])
    }
  }

  async registerRemoteButton(device, seed, name) {
    const dt = this.api.matter.deviceTypes
    if (!dt.GenericSwitch) return
    const acc = {
      ...this.buildBaseMeta(device, seed, name, dt.GenericSwitch),
      clusters: {
        switch: {
          numberOfPositions: 2,
          currentPosition: 0,
          multiPressMax: 2,
        },
      },
    }
    await this.commitAccessory(acc)
  }

  syncSwitchState(device, outlet, isOn) {
    if (!this.isActive() || !device) return
    const kind = kindOf(device.uiid, device)
    const seeds = []
    if (kind === 'multi') {
      if (outlet === 'all') {
        const count = Math.max(device.channels || 1, 1)
        for (let i = 1; i <= count; i += 1) seeds.push(`${device.deviceId}SW${i}`)
      } else {
        seeds.push(`${device.deviceId}SW${Number(outlet) + 1}`)
      }
    } else if (kind === 'fan' && Number(outlet) === 0) {
      seeds.push(`${device.deviceId}SW1`)
    } else {
      seeds.push(`${device.deviceId}SWX`)
    }

    const role = this.platform.roleForDevice(device, outlet === 'single' || outlet === 'all' ? 0 : Number(outlet))
    for (const seed of seeds) {
      const uuid = this.seedToUuid.get(seed)
      if (!uuid || !this.registered.has(uuid)) continue
      if (role === 'valve') {
        const st = isOn ? 1 : 0
        void this.api.matter.updateAccessoryState(uuid, 'valveConfigurationAndControl', { currentState: st, targetState: st }).catch(() => {})
      } else if (role === 'lock') {
        void this.api.matter.updateAccessoryState(uuid, 'doorLock', { lockState: isOn ? 2 : 1 }).catch(() => {})
      } else {
        void this.api.matter.updateAccessoryState(uuid, 'onOff', { onOff: Boolean(isOn) }).catch(() => {})
      }
    }
  }

  syncPowerTelemetry(device) {
    if (!this.isActive() || !device?.telemetry) return
    const seed = kindOf(device.uiid, device) === 'multi' ? `${device.deviceId}SW1` : `${device.deviceId}SWX`
    const uuid = this.seedToUuid.get(seed)
    if (!uuid || !this.registered.has(uuid)) return
    const clusters = this.powerClustersFor(device)
    if (clusters.electricalPowerMeasurement) {
      void this.api.matter.updateAccessoryState(uuid, 'electricalPowerMeasurement', clusters.electricalPowerMeasurement).catch(() => {})
    }
    if (clusters.electricalEnergyMeasurement) {
      const now = Date.now()
      const last = this.lastEnergyPushAt.get(uuid) || 0
      if (now - last >= ENERGY_PUSH_MIN_INTERVAL_MS) {
        this.lastEnergyPushAt.set(uuid, now)
        void this.api.matter.updateAccessoryState(uuid, 'electricalEnergyMeasurement', clusters.electricalEnergyMeasurement).catch(() => {})
      }
    }
  }

  syncSensorOrExtendedState(device) {
    if (!this.isActive() || !device) return
    const kind = kindOf(device.uiid, device)
    if (kind === 'motion') {
      const uuid = this.seedToUuid.get(`${device.deviceId}SWX`)
      if (uuid && this.registered.has(uuid)) {
        const occupied = Boolean(this.platform.motionStates.get(device.deviceId))
        void this.api.matter.updateAccessoryState(uuid, 'occupancySensing', { occupancy: { occupied } }).catch(() => {})
      }
      return
    }
    if (kind === 'dimmer' || kind === 'light_cct' || kind === 'light_rgb') {
      const uuid = this.seedToUuid.get(`${device.deviceId}SWX`)
      if (uuid && this.registered.has(uuid)) {
        if (typeof device.brightness === 'number') {
          void this.api.matter.updateAccessoryState(uuid, 'levelControl', { currentLevel: percentToMatterLevel(device.brightness) }).catch(() => {})
        }
        if (kind !== 'dimmer') {
          const colorPatch = {}
          if (typeof device.colorTempMireds === 'number') colorPatch.colorTemperatureMireds = clamp(device.colorTempMireds, 140, 500)
          if (kind === 'light_rgb' && typeof device.hue === 'number') colorPatch.currentHue = hueDegToMatter(device.hue)
          if (kind === 'light_rgb' && typeof device.saturation === 'number') colorPatch.currentSaturation = satPctToMatter(device.saturation)
          if (Object.keys(colorPatch).length > 0) {
            void this.api.matter.updateAccessoryState(uuid, 'colorControl', colorPatch).catch(() => {})
          }
        }
      }
      return
    }
    if (kind === 'fan') {
      const uuid = this.seedToUuid.get(`${device.deviceId}FAN`)
      if (uuid && this.registered.has(uuid)) {
        const speedPct = clamp(device.fanSpeedPct ?? 0, 0, 100)
        const fanMode = speedPct === 0 ? 0 : (speedPct <= 34 ? 1 : (speedPct <= 67 ? 2 : 3))
        void this.api.matter.updateAccessoryState(uuid, 'fanControl', { fanMode, percentSetting: speedPct, percentCurrent: speedPct }).catch(() => {})
      }
      return
    }
    if (kind === 'cover') {
      const uuid = this.seedToUuid.get(`${device.deviceId}COV`)
      if (uuid && this.registered.has(uuid)) {
        const lift = Math.round((100 - clamp(device.coverPosition ?? 0, 0, 100)) * 100)
        void this.api.matter.updateAccessoryState(uuid, 'windowCovering', {
          currentPositionLiftPercent100ths: lift,
          targetPositionLiftPercent100ths: lift,
        }).catch(() => {})
      }
      return
    }
    if (kind === 'thermostat') {
      const uuid = this.seedToUuid.get(`${device.deviceId}THM`)
      if (uuid && this.registered.has(uuid)) {
        const patch = {}
        if (typeof device.temperatureC === 'number') patch.localTemperature = Math.round(device.temperatureC * 100)
        if (typeof device.targetTemperatureC === 'number') patch.occupiedHeatingSetpoint = Math.round(device.targetTemperatureC * 100)
        if (Object.keys(patch).length > 0) {
          void this.api.matter.updateAccessoryState(uuid, 'thermostat', patch).catch(() => {})
        }
      }
      return
    }
    if (kind === 'sensor_th') {
      const uT = this.seedToUuid.get(`${device.deviceId}TMP`)
      if (uT && this.registered.has(uT) && typeof device.temperatureC === 'number') {
        void this.api.matter.updateAccessoryState(uT, 'temperatureMeasurement', { measuredValue: Math.round(device.temperatureC * 100) }).catch(() => {})
      }
      const uH = this.seedToUuid.get(`${device.deviceId}HUM`)
      if (uH && this.registered.has(uH) && typeof device.humidityPct === 'number') {
        void this.api.matter.updateAccessoryState(uH, 'relativeHumidityMeasurement', { measuredValue: Math.round(device.humidityPct * 100) }).catch(() => {})
      }
      return
    }
    if (kind === 'sensor_contact') {
      const u = this.seedToUuid.get(`${device.deviceId}SNS`)
      if (u && this.registered.has(u)) {
        void this.api.matter.updateAccessoryState(u, 'booleanState', { stateValue: !device.contactOpen }).catch(() => {})
      }
      return
    }
    if (kind === 'sensor_leak') {
      const u = this.seedToUuid.get(`${device.deviceId}SNS`)
      if (u && this.registered.has(u)) {
        void this.api.matter.updateAccessoryState(u, 'booleanState', { stateValue: Boolean(device.leakDetected) }).catch(() => {})
      }
      return
    }
    if (kind === 'sensor_smoke') {
      const u = this.seedToUuid.get(`${device.deviceId}SNS`)
      if (u && this.registered.has(u)) {
        void this.api.matter.updateAccessoryState(u, 'smokeCoAlarm', { smokeState: device.smokeDetected ? 2 : 0 }).catch(() => {})
      }
    }
  }

  emitButtonPress(seed, gestureType = 0) {
    if (!this.isActive()) return
    const uuid = this.seedToUuid.get(seed)
    if (!uuid || !this.registered.has(uuid)) return
    const gesture = gestureType === 1 ? 'doublePress' : (gestureType === 2 ? 'longPress' : 'singlePress')
    if (this.api?.matter?.switch?.emitGesture) {
      void this.api.matter.switch.emitGesture(uuid, gesture).catch(() => {})
    } else if (this.api?.matter?.triggerAccessoryEvent) {
      const count = gestureType === 1 ? 2 : 1
      const ev = gestureType === 2 ? 'longPress' : 'multiPressComplete'
      void this.api.matter.triggerAccessoryEvent(uuid, 'switch', ev, {
        newPosition: 1,
        totalNumberOfPressesCounted: count,
      }).catch(() => {})
    }
  }

  async removeDevice(deviceId) {
    if (!this.isActive() || !deviceId) return
    const toRemove = []
    for (const [uuid, acc] of this.registered.entries()) {
      if (acc?.context?.deviceId === deviceId) {
        toRemove.push(acc)
        this.registered.delete(uuid)
        this.cached.delete(uuid)
        this.lastEnergyPushAt.delete(uuid)
      }
    }
    for (const [uuid, entry] of this.cached.entries()) {
      if (entry?.context?.deviceId === deviceId) {
        toRemove.push(entry.raw || entry)
        this.cached.delete(uuid)
      }
    }
    if (toRemove.length > 0) {
      await this.api.matter.unregisterPlatformAccessories(this.pluginName, this.platformName, toRemove).catch(() => {})
    }
  }
}
