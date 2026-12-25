import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { buildDashboardData, buildDiagnosticsPayload } from '../homebridge-ui/server.js'
import { CloudLink } from '../lib/cloud.js'
import { ewelinkCtToMireds, hsvToRgb, miredsToEwelinkCt, percentToMatterLevel, rgbToHsv } from '../lib/color-utils.js'
import { hasPowerTelemetryUiid, isRelayKind, isSensorOnlyKind, kindOf } from '../lib/kinds.js'
import { LanControl } from '../lib/lan.js'
import {
  canonicalGrant,
  isTrialLicenseKey,
  keyHashOf,
  saveLicenseEnvelope,
  startTrialLicense,
  syncLicense,
} from '../lib/license.js'
import Platform from '../lib/platform.js'
import {
  classifyWifiRssi,
  extractPowerTelemetry,
  matchOverloadRule,
  parseOverloadRules,
  recordNetworkSample,
} from '../lib/telemetry.js'

const { HapStatusError, HAPStatus } = createRequire('/usr/local/lib/node_modules/homebridge/package.json')('@homebridge/hap-nodejs')

const { publicKey: testPubKey, privateKey: testPrivKey } = generateKeyPairSync('ed25519')
const TEST_PUB_PEM = testPubKey.export({ type: 'spki', format: 'pem' })
const TEST_BRIDGE_ID = 'HB-112233445566778899AABBCC'
const TEST_PRO_KEY = 'REACH-PRO-AAAA-BBBB-CCCC-DDDD'
const TEST_TRIAL_KEY = 'REACH-TRIAL-1122-3344-5566-7788'

function signTestGrant({
  bridgeId = TEST_BRIDGE_ID,
  key = TEST_PRO_KEY,
  plan = 'monthly',
  lifetime = false,
  paidUntil = new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
  offlineUntil = new Date(Date.now() + 14 * 86400 * 1000).toISOString(),
} = {}) {
  const grant = {
    v: 3,
    bridgeId,
    keyHash: keyHashOf(key),
    plan,
    lifetime,
    paidUntil: lifetime ? null : paidUntil,
    offlineUntil,
    cancelAtPeriodEnd: false,
    issuedAt: new Date().toISOString(),
  }
  const sig = cryptoSign(null, Buffer.from(canonicalGrant(grant), 'utf8'), testPrivKey).toString('base64url')
  return { ...grant, sig }
}

function quietLog() {
  return Object.assign(() => {}, { info() {}, warn() {}, error() {}, debug() {} })
}

describe('Phase 1: Zero-Tracking License Sync, 14-Day Trial & updateDisplayName()', () => {
  it('syncLicense sends strictly { action, licenseKey, bridgeId, version } with ZERO PII or user tracking fields', async () => {
    let postedBody = null
    const grant = signTestGrant()
    const res = await syncLicense({
      licenseKey: TEST_PRO_KEY,
      bridgeId: TEST_BRIDGE_ID,
      version: '1.1.0',
      publicKeyPem: TEST_PUB_PEM,
      // Attempt to pass extra properties that older clients used to send
      username: 'private@user.com',
      bridgeName: 'Secret Home',
      deviceCount: 19,
      pinnedIps: 15,
      events: [{ secret: true }],
      fetchImpl: async (_url, opts) => {
        postedBody = JSON.parse(opts.body)
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, active: true, status: 'active', grant }),
        }
      },
    })
    assert.equal(res.ok, true)
    assert.deepEqual(Object.keys(postedBody).sort(), ['action', 'bridgeId', 'licenseKey', 'version'])
    assert.equal(postedBody.username, undefined)
    assert.equal(postedBody.bridgeName, undefined)
    assert.equal(postedBody.deviceCount, undefined)
    assert.equal(postedBody.pinnedIps, undefined)
    assert.equal(postedBody.events, undefined)
  })

  it('Platform makes zero HTTP calls to egphp.com when licenseKey is omitted (100% Free Core privacy)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-zero-net-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({ devices: [] }))
    let httpCalls = 0
    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate: (s) => `zn-${s}` },
        Categories: { SWITCH: 8 },
        Service: { Switch: 'Switch', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On' },
        HapStatusError,
        HAPStatus,
      },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }
    const p = new Platform(quietLog(), { autoDiscoverIps: false }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      backfillLogPath: null,
      monitor: false,
      fetchImpl: async () => {
        httpCalls += 1
        throw new Error('should never call license server without licenseKey')
      },
    })
    await launch()
    assert.equal(httpCalls, 0)
    assert.equal(p.licenseTimer, null)
    p.shutdown()
  })

  it('startTrialLicense verifies Ed25519 v3 hardware-bound 14-day trial grant and rejects forged signature', async () => {
    assert.equal(isTrialLicenseKey(TEST_TRIAL_KEY), true)
    assert.equal(isTrialLicenseKey(TEST_PRO_KEY), false)

    const trialGrant = signTestGrant({
      key: TEST_TRIAL_KEY,
      plan: 'trial',
      paidUntil: new Date(Date.now() + 14 * 86400 * 1000).toISOString(),
    })

    const ok = await startTrialLicense({
      bridgeId: TEST_BRIDGE_ID,
      version: '1.1.0',
      publicKeyPem: TEST_PUB_PEM,
      fetchImpl: async (_url, opts) => {
        const body = JSON.parse(opts.body)
        assert.deepEqual(Object.keys(body).sort(), ['action', 'bridgeId', 'version'])
        assert.equal(body.action, 'start_trial')
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            active: true,
            status: 'trial',
            licenseKey: TEST_TRIAL_KEY,
            grant: trialGrant,
          }),
        }
      },
    })
    assert.equal(ok.ok, true)
    assert.equal(ok.active, true)
    assert.equal(ok.licenseKey, TEST_TRIAL_KEY)

    const forged = await startTrialLicense({
      bridgeId: TEST_BRIDGE_ID,
      version: '1.1.0',
      publicKeyPem: TEST_PUB_PEM,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          active: true,
          licenseKey: TEST_TRIAL_KEY,
          grant: { ...trialGrant, paidUntil: '2099-01-01T00:00:00Z' },
        }),
      }),
    })
    assert.equal(forged.ok, false)
    assert.equal(forged.reason, 'invalid_signature')
  })

  it('configureAccessory prefers official Homebridge accessory.updateDisplayName() when available', () => {
    let updatedViaMethod = null
    const acc = {
      UUID: 'u-official',
      displayName: 'Kitchen Light  ',
      services: [],
      updateDisplayName(clean) {
        updatedViaMethod = clean
        this.displayName = clean
      },
    }
    const p = new Platform(quietLog(), {}, { on() {} })
    p.configureAccessory(acc)
    assert.equal(updatedViaMethod, 'Kitchen Light')
    assert.equal(acc.displayName, 'Kitchen Light')
  })
})

describe('Phase 2A: Sonoff DIY Mode Auto-Discovery, Plaintext Control & Cloud Filter', () => {
  it('discovers _ewelink._tcp DIY mDNS device, controls via plaintext port 8081, and protects DIY from Cloud deletion prune', async () => {
    const receivedBodies = []
    const server = await new Promise((resolve) => {
      const s = http.createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          receivedBodies.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
          res.end(JSON.stringify({ seq: 1, error: 0 }))
        })
      })
      s.listen(0, '127.0.0.1', () => resolve(s))
    })
    const { port } = server.address()

    const dir = mkdtempSync(join(tmpdir(), 'reach-diy-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [
        { deviceId: 'cloud-gone', name: 'Deleted Cloud Switch', uiid: 1, ip: '192.168.0.50', lanKey: 'k1', channels: 1, outlets: ['off'] },
      ],
    }))

    const registered = []
    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate: (s) => `diy-${s}` },
        Categories: { SWITCH: 8 },
        Service: { Switch: 'Switch', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', SerialNumber: 'SN' },
        HapStatusError,
        HAPStatus,
      },
      platformAccessory: class {
        constructor(name, uuid, cat) {
          this.displayName = name
          this.UUID = uuid
          this.category = cat
          this.context = {}
          this.svcs = new Map()
        }
        getService(t) {
          if (t === 'Info') return { setCharacteristic() { return this } }
          return this.svcs.get(t) || null
        }
        addService(t) {
          const s = { getCharacteristic: () => ({ value: false, onGet() {}, onSet() {}, updateValue(v) { this.value = v } }) }
          this.svcs.set(t, s)
          return s
        }
      },
      registerPlatformAccessories(_plg, _plt, list) { registered.push(...list) },
      unregisterPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }

    const p = new Platform(quietLog(), { diyMode: true, autoDiscoverIps: false }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      backfillLogPath: null,
      monitor: false,
    })
    await launch()

    p.lan.postJson = async (_ip, path, body) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return r.json()
    }

    // Broadcast a Sonoff MINI DIY mDNS TXT advertisement (type=diy_plug, encrypt=false)
    p.lan.consume({
      answers: [
        {
          type: 'TXT',
          name: 'eWeLink_1000diy999._ewelink._tcp.local',
          data: [
            Buffer.from('id=1000diy999'),
            Buffer.from('type=diy_plug'),
            Buffer.from('apivers=1'),
            Buffer.from('data1={"switch":"off","startup":"off","pulse":"off"}'),
          ],
        },
      ],
    }, { address: '127.0.0.1' })

    const diyDev = p.deviceById('1000diy999')
    assert.ok(diyDev, 'DIY device should be auto-discovered and added to registry')
    assert.equal(diyDev.diy, true)
    assert.equal(registered.some((a) => a.UUID === 'diy-1000diy999SWX'), true)

    // Control DIY device with zero Cloud account and zero license key (Free Core!)
    await p.command(diyDev, 'single', true)
    assert.equal(receivedBodies.length, 1)
    assert.equal(receivedBodies[0].url, '/zeroconf/switch')
    assert.equal(receivedBodies[0].body.encrypt, undefined, 'DIY payload must be unencrypted JSON')
    assert.deepEqual(receivedBodies[0].body.data, { switch: 'on' })

    // Authoritative Cloud sync only knows about another cloud device -> prunes 'cloud-gone' but keeps '1000diy999'!
    p.mergeCloud([
      { deviceid: 'cloud-keep', name: 'Cloud Keep', online: true, extra: { uiid: 1 }, params: { switch: 'on' } },
    ], { authoritative: true })

    assert.equal(Boolean(p.deviceById('cloud-gone')), false, 'deleted cloud device pruned')
    assert.equal(Boolean(p.deviceById('1000diy999')), true, 'local DIY device preserved across cloud sync')

    p.shutdown()
    server.close()
  })

  it('CloudLink filters eWeLink homes by name or ID when config.homes is specified', async () => {
    const fetchedFamilies = []
    const cloud = new CloudLink({
      username: 'u@example.com',
      password: 'p',
      homesFilter: ['Beach Villa'],
      fetch: async (url) => {
        if (url.includes('/v2/user/login')) {
          return { json: async () => ({ error: 0, data: { at: 't', user: { apikey: 'ak' } } }) }
        }
        if (url.includes('/v2/family')) {
          return {
            json: async () => ({
              error: 0,
              data: {
                familyList: [
                  { id: 'fam-1', name: 'Cairo Home' },
                  { id: 'fam-2', name: 'Beach Villa' },
                ],
              },
            }),
          }
        }
        if (url.includes('/v2/device/thing')) {
          fetchedFamilies.push(url)
          return { json: async () => ({ error: 0, data: { thingList: [] } }) }
        }
        throw new Error(`unexpected ${url}`)
      },
    })
    const auth = await cloud.login()
    cloud.token = auth.at
    await cloud.fetchDevices()
    assert.equal(fetchedFamilies.length, 1)
    assert.match(fetchedFamilies[0], /familyid=fam-2/)
  })
})

describe('Phase 2B: Local Power/Energy Telemetry, Wi-Fi RSSI Health & Pro Overload Safety Cut', () => {
  it('parses decimal (S31/POW), centi-scaled (POW Elite UIID 190), and dual-channel (DUALR3 UIID 126) power & integrates Wh', () => {
    const s31 = { deviceId: 's31', uiid: 32 }
    const t1 = extractPowerTelemetry(s31, { power: '120.5', voltage: '229.8', current: '0.53' }, 1_000_000)
    assert.equal(t1.powerW, 120.5)
    assert.equal(t1.voltageV, 229.8)
    assert.equal(t1.currentA, 0.53)
    assert.equal(t1.totalWh, 0)

    // 10 minutes later at 120.5W -> ~20.08 Wh integrated
    const t2 = extractPowerTelemetry(s31, { power: '120.5' }, 1_000_000 + 10 * 60 * 1000)
    assert.equal(t2.totalWh > 20 && t2.totalWh < 20.2, true)

    const powElite = { deviceId: 'pe', uiid: 190 }
    const pe = extractPowerTelemetry(powElite, { power: 14520, voltage: 23010, current: 631, dayKwh: 345 }, 2_000_000)
    assert.equal(pe.powerW, 145.2)
    assert.equal(pe.voltageV, 230.1)
    assert.equal(pe.currentA, 6.31)
    assert.equal(pe.totalWh, 345000)

    const dualR3 = { deviceId: 'dr3', uiid: 126 }
    const dr = extractPowerTelemetry(dualR3, { actPow_00: 5000, actPow_01: 7550, voltage_00: 22800, current_00: 22, current_01: 33 }, 3_000_000)
    assert.equal(dr.powerW, 125.5)
    assert.equal(dr.voltageV, 228)
    assert.equal(dr.currentA, 0.55)
  })

  it('tracks Wi-Fi RSSI signal quality and rolling LAN latency/packet loss', () => {
    assert.equal(classifyWifiRssi(-52), 'excellent')
    assert.equal(classifyWifiRssi(-66), 'good')
    assert.equal(classifyWifiRssi(-75), 'fair')
    assert.equal(classifyWifiRssi(-86), 'weak')

    const dev = { deviceId: 'd1' }
    recordNetworkSample(dev, { rssi: -83, latencyMs: 24, ok: true }, 1000)
    recordNetworkSample(dev, { latencyMs: 36, ok: true }, 2000)
    recordNetworkSample(dev, { ok: false }, 3000)
    recordNetworkSample(dev, { ok: false }, 4000)
    assert.equal(dev.netHealth.rssi, -83)
    assert.equal(dev.netHealth.signalQuality, 'weak')
    assert.equal(dev.netHealth.avgLatencyMs, 30)
    assert.equal(dev.netHealth.lossPct, 50)
  })

  it('automatically cuts relay power when Watt overload exceeds threshold with active Reach Pro grant', async () => {
    const rules = parseOverloadRules(['Water Heater@2500W@0s', { device: 'AC', maxWatts: 3000, holdSeconds: 5 }])
    assert.equal(rules.length, 2)
    assert.equal(matchOverloadRule({ deviceId: 'h1', name: 'Water Heater' }, rules)?.maxWatts, 2500)

    const dir = mkdtempSync(join(tmpdir(), 'reach-overload-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [
        { deviceId: 'heater-1', name: 'Water Heater', uiid: 190, ip: '192.168.0.88', lanKey: 'hk', channels: 1, outlets: ['on'] },
      ],
    }))

    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate: (s) => `ov-${s}` },
        Categories: { SWITCH: 8 },
        Service: { Switch: 'Switch', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On' },
        HapStatusError,
        HAPStatus,
      },
      platformAccessory: class {
        constructor(n, id) { this.displayName = n; this.UUID = id; this.context = {} }
        getService(t) {
          return t === 'Info'
            ? { setCharacteristic() { return this } }
            : { getCharacteristic: () => ({ value: true, onGet() {}, onSet() {}, updateValue(v) { this.value = v } }) }
        }
      },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }

    const p = new Platform(quietLog(), {
      licenseKey: TEST_PRO_KEY,
      autoDiscoverIps: false,
      overloadCutDevices: ['Water Heater@2500W@0s'],
    }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      backfillLogPath: null,
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      monitor: false,
    })
    await launch()
    p.license = signTestGrant({ lifetime: true, plan: 'lifetime' })

    const cuts = []
    p.lan.sendSwitch = async (id, outlet, on) => {
      cuts.push([id, outlet, on])
      return true
    }

    // Report 2850W (> 2500W limit) over LAN -> triggers immediate protective OFF!
    p.apply('heater-1', { switches: [{ outlet: 0, switch: 'on' }], power: 285000, voltage: 22800 }, { transport: 'lan' })
    await new Promise((r) => setTimeout(r, 40))

    assert.deepEqual(cuts, [['heater-1', 0, false]])
    assert.equal(p.deviceById('heater-1').outlets[0], 'off')
    assert.equal(p.history.list().some((e) => e.source === 'overload_cut' && e.state === 'off'), true)
    p.shutdown()
  })
})

describe('Phase 2C: Native Homebridge 2.5+ Matter Bridge (supports-matter + Energy 1.3)', () => {
  it('registers Matter 1.3 endpoints (OnOffOutlet with power/energy, ExtendedColorLight, WindowCovering, Sensors, R5 Switch) and throttles cumulative energy pushes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-matter-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [
        {
          deviceId: 'pow-1',
          name: 'Washer Plug',
          uiid: 190,
          model: 'POWR316D',
          ip: '192.168.0.60',
          lanKey: 'pk',
          channels: 1,
          outlets: ['on'],
          telemetry: { powerW: 450.5, voltageV: 230.2, currentA: 1.95, totalWh: 1250 },
        },
        {
          deviceId: 'rgb-1',
          name: 'Studio Strip',
          uiid: 59,
          model: 'L1',
          ip: '192.168.0.61',
          lanKey: 'rk',
          channels: 1,
          outlets: ['on'],
          brightness: 80,
          hue: 180,
          saturation: 100,
          colorTempMireds: 250,
        },
        {
          deviceId: 'curtain-1',
          name: 'Living Curtain',
          uiid: 126,
          workMode: 2,
          model: 'DUALR3',
          ip: '192.168.0.62',
          lanKey: 'ck',
          channels: 2,
          coverPosition: 75,
        },
        {
          deviceId: 'th-1',
          name: 'Nursery Climate',
          uiid: 7014,
          model: 'SNZB-02P',
          temperatureC: 23.4,
          humidityPct: 48.5,
        },
        {
          deviceId: 'smoke-1',
          name: 'Kitchen Smoke',
          uiid: 5026,
          model: 'ZigbeeSmoke',
          smokeDetected: false,
          batteryPct: 92,
        },
        {
          deviceId: 'r5-gw',
          name: 'Hallway MINIR4',
          uiid: 138,
          model: 'MINIR4',
          ip: '192.168.0.63',
          lanKey: 'gk',
          channels: 1,
          outlets: ['off'],
        },
      ],
    }))

    const matterRegistered = new Map()
    const clusterUpdates = []
    const matterEvents = []

    const fakeMatterApi = {
      isMatterEnabled: () => true,
      isMatterExternalsOnly: () => false,
      uuid: { generate: (s) => `m-${s}` },
      deviceTypes: {
        OnOffSwitch: 'OnOffSwitch',
        OnOffLight: 'OnOffLight',
        OnOffOutlet: 'OnOffOutlet',
        DimmableLight: 'DimmableLight',
        ColorTemperatureLight: 'ColorTemperatureLight',
        ExtendedColorLight: 'ExtendedColorLight',
        Fan: 'Fan',
        WindowCovering: 'WindowCovering',
        Thermostat: 'Thermostat',
        OccupancySensor: 'OccupancySensor',
        MotionSensor: 'MotionSensor',
        TemperatureSensor: 'TemperatureSensor',
        HumiditySensor: 'HumiditySensor',
        ContactSensor: 'ContactSensor',
        LeakSensor: 'LeakSensor',
        SmokeSensor: 'SmokeSensor',
        WaterValve: 'WaterValve',
        DoorLock: 'DoorLock',
        GenericSwitch: 'GenericSwitch',
      },
      clusterNames: {},
      async registerPlatformAccessories(_plugin, _platform, list) {
        for (const acc of list) matterRegistered.set(acc.UUID, acc)
      },
      async unregisterPlatformAccessories(_plugin, _platform, list) {
        for (const acc of list) matterRegistered.delete(acc.UUID)
      },
      async updateAccessoryState(uuid, cluster, attrs) {
        clusterUpdates.push({ uuid, cluster, attrs })
      },
      async triggerAccessoryEvent(uuid, cluster, event, payload) {
        matterEvents.push({ uuid, cluster, event, payload })
      },
    }

    let launch
    const api = {
      user: { storagePath: () => dir },
      isHapEnabled: () => false, // Pure Matter-only mode test!
      isMatterEnabled: () => true,
      matter: fakeMatterApi,
      hap: {
        uuid: { generate: (s) => `h-${s}` },
        HapStatusError,
        HAPStatus,
      },
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }

    const p = new Platform(quietLog(), {
      autoDiscoverIps: false,
      deviceOverrides: { 'pow-1': 'outlet' },
    }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      backfillLogPath: null,
      monitor: false,
    })

    // Pre-cache one Matter accessory to verify configureMatterAccessory adoption
    p.configureMatterAccessory({
      UUID: 'm-matter:pow-1SWX',
      displayName: 'Washer Plug',
      context: { deviceId: 'pow-1' },
    })

    await launch()
    await new Promise((r) => setTimeout(r, 30))

    // 1) POW Elite registered as OnOffOutlet with Matter 1.3 mW / mV / mA & cumulative mWh
    const outletAcc = matterRegistered.get('m-matter:pow-1SWX')
    assert.ok(outletAcc)
    assert.equal(outletAcc.deviceType, 'OnOffOutlet')
    assert.equal(outletAcc.clusters.electricalPowerMeasurement.activePower, 450500)
    assert.equal(outletAcc.clusters.electricalPowerMeasurement.voltage, 230200)
    assert.equal(outletAcc.clusters.electricalPowerMeasurement.activeCurrent, 1950)
    assert.equal(outletAcc.clusters.electricalEnergyMeasurement.cumulativeEnergyImported.energy, 1250000)

    // 2) RGB strip registered as ExtendedColorLight
    const rgbAcc = matterRegistered.get('m-matter:rgb-1SWX')
    assert.ok(rgbAcc)
    assert.equal(rgbAcc.deviceType, 'ExtendedColorLight')
    assert.equal(rgbAcc.clusters.levelControl.currentLevel, percentToMatterLevel(80))

    // 3) DUALR3 in workMode=2 registered as WindowCovering
    const covAcc = matterRegistered.get('m-matter:curtain-1COV')
    assert.ok(covAcc)
    assert.equal(covAcc.deviceType, 'WindowCovering')
    assert.equal(covAcc.clusters.windowCovering.currentPositionLiftPercent100ths, 2500) // 75% open = 25% closed tilt/lift100ths

    // 4) SNZB-02P registered as Temperature + Humidity Matter sensors, and SmokeSensor has PowerSource battery
    const tmpAcc = matterRegistered.get('m-matter:th-1TMP')
    const humAcc = matterRegistered.get('m-matter:th-1HUM')
    const smokeAcc = matterRegistered.get('m-matter:smoke-1SNS')
    assert.ok(tmpAcc)
    assert.ok(humAcc)
    assert.ok(smokeAcc)
    assert.equal(tmpAcc.clusters.temperatureMeasurement.measuredValue, 2340)
    assert.equal(humAcc.clusters.relativeHumidityMeasurement.measuredValue, 4850)
    assert.equal(smokeAcc.clusters.powerSource.batPercentRemaining, 184) // 92% * 2

    // 5) Two rapid power updates within 3s -> activePower updates twice, cumulativeEnergy throttled to 1 push!
    clusterUpdates.length = 0
    p.apply('pow-1', { power: 50000, voltage: 23000, current: 217 }, { transport: 'lan' })
    p.apply('pow-1', { power: 51000, voltage: 23000, current: 221 }, { transport: 'lan' })
    await new Promise((r) => setTimeout(r, 20))
    const powerPushes = clusterUpdates.filter((u) => u.cluster === 'electricalPowerMeasurement')
    const energyPushes = clusterUpdates.filter((u) => u.cluster === 'electricalEnergyMeasurement')
    assert.equal(powerPushes.length, 2)
    assert.equal(energyPushes.length, 1, 'ElectricalEnergyMeasurement must be throttled to <= 1 write per 30s')

    // 6) Local eWeLink-Remote R5 button press through MINIR4 dynamically spawns GenericSwitch and fires gesture!
    p.apply('r5-gw', { outlet: 2, action: 'double', trigTime: '1700000001000' }, { transport: 'lan' })
    await new Promise((r) => setTimeout(r, 30))
    const r5Acc = matterRegistered.get('m-matter:r5-gwR5_3')
    assert.ok(r5Acc, 'R5 sub-button channel 3 must auto-register as Matter GenericSwitch')
    assert.equal(r5Acc.deviceType, 'GenericSwitch')
    assert.equal(matterEvents.some((e) => e.uuid === 'm-matter:r5-gwR5_3' && e.event === 'multiPressComplete'), true)

    p.shutdown()
  })
})

describe('Phase 2D: 100+ UIID Catalog, Color Utils, Simulated Blinds/Garage & Redacted UI Diagnostics', () => {
  it('maps extended UIIDs, DUALR3 motor workMode, and HSV/Mired conversions accurately', () => {
    assert.equal(kindOf(44), 'dimmer')
    assert.equal(kindOf(103), 'light_cct')
    assert.equal(kindOf(104), 'light_rgb')
    assert.equal(kindOf(34), 'fan')
    assert.equal(kindOf(7006), 'cover')
    assert.equal(kindOf(126, { workMode: 1 }), 'multi')
    assert.equal(kindOf(126, { workMode: 2 }), 'cover')
    assert.equal(kindOf(181), 'thermostat')
    assert.equal(kindOf(7014), 'sensor_th')
    assert.equal(kindOf(7003), 'sensor_contact')
    assert.equal(kindOf(7019), 'sensor_leak')
    assert.equal(kindOf(5026), 'sensor_smoke')
    assert.equal(kindOf(7000), 'remote_button')
    assert.equal(isSensorOnlyKind('sensor_leak'), true)
    assert.equal(isRelayKind('multi'), true)
    assert.equal(hasPowerTelemetryUiid(190), true)

    const rgb = hsvToRgb(120, 100, 100)
    assert.deepEqual(rgb, { r: 0, g: 255, b: 0 })
    const hsv = rgbToHsv(0, 255, 0)
    assert.equal(hsv.h, 120)
    assert.equal(hsv.s, 100)

    const ct = miredsToEwelinkCt(153) // cool daylight -> high ct
    assert.ok(ct >= 245)
    assert.ok(ewelinkCtToMireds(255) <= 160)
  })

  it('prevents opposing motor relay overlap when retargeting a simulated 2-channel blind mid-travel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-blind-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [{
        deviceId: 'dual-blind',
        name: 'Patio Blind',
        uiid: 126,
        workMode: 1,
        ip: '192.168.0.77',
        lanKey: 'bk',
        channels: 2,
        outlets: ['off', 'off'],
        coverPosition: 0,
      }],
    }))

    const handlers = new Map()
    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate: (s) => `bl-${s}` },
        Categories: { WINDOW_COVERING: 14 },
        Service: { WindowCovering: 'WindowCovering', AccessoryInformation: 'Info' },
        Characteristic: {
          CurrentPosition: 'CurrentPosition',
          TargetPosition: 'TargetPosition',
          PositionState: 'PositionState',
          Manufacturer: 'Mfr',
          Model: 'Model',
          SerialNumber: 'SN',
        },
        HapStatusError,
        HAPStatus,
      },
      platformAccessory: class {
        constructor(name, uuid) { this.displayName = name; this.UUID = uuid; this.context = {}; this.svcs = new Map() }
        getService(t) {
          if (t === 'Info') return { setCharacteristic() { return this } }
          return this.svcs.get(t) || null
        }
        addService(t) {
          const chars = new Map()
          const s = {
            getCharacteristic(ch) {
              if (!chars.has(ch)) {
                chars.set(ch, {
                  value: 0,
                  onSet(fn) { handlers.set(ch, fn) },
                  updateValue(v) { this.value = v },
                })
              }
              return chars.get(ch)
            },
          }
          this.svcs.set(t, s)
          return s
        }
      },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }

    const p = new Platform(quietLog(), {
      autoDiscoverIps: false,
      deviceOverrides: {
        'Patio Blind': { role: 'blind', travelSeconds: 2 },
      },
    }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      backfillLogPath: null,
      monitor: false,
    })
    await launch()

    const relayLog = []
    p.lan.sendSwitch = async (_id, outlet, on) => {
      relayLog.push([outlet, on])
      return true
    }

    // Command Open to 100% -> turns relay 0 ON
    await handlers.get('TargetPosition')(100)
    await new Promise((r) => setTimeout(r, 80))
    // Mid-travel reverse to 0% -> MUST turn relay 0 OFF BEFORE turning relay 1 ON!
    await handlers.get('TargetPosition')(0)

    assert.deepEqual(relayLog.slice(0, 3), [
      [0, true],  // start opening
      [0, false], // stop opening winding first!
      [1, true],  // engage closing winding safely
    ])
    p.shutdown()
  })

  it('homebridge-ui server exposes license tier, power summary, weak Wi-Fi count, and 100% secret-redacted diagnostics', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-ui-srv-'))
    const reachDir = join(dir, 'ewelink-reach')
    // Write config with sensitive password & licenseKey to verify redaction
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      platforms: [{
        platform: 'eWeLink',
        name: 'eWeLink',
        username: 'secret-owner@egphp.com',
        password: 'SUPER-SECRET-PASSWORD-999',
        licenseKey: TEST_PRO_KEY,
        frigateInternalKey: 'FRIGATE-SECRET-TOKEN',
        alwaysOnDevices: ['Bathroom'],
      }],
    }))
    saveLicenseEnvelope(join(reachDir, 'license.json'), signTestGrant({ lifetime: true, plan: 'lifetime' }))
    writeFileSync(join(reachDir, 'registry.json'), JSON.stringify({
      devices: [
        {
          deviceId: '10022e8c89',
          name: 'kitchen',
          uiid: 190,
          ip: '192.168.0.136',
          lanKey: 'SECRET-LAN-AES-KEY-12345',
          online: true,
          lanOnline: true,
          netHealth: { rssi: -84, signalQuality: 'weak', avgLatencyMs: 28, lossPct: 35 },
          telemetry: { powerW: 312.4, voltageV: 229.1, currentA: 1.36, totalWh: 940 },
        },
      ],
    }))

    const dash = buildDashboardData(dir)
    assert.equal(dash.version, '1.1.0')
    assert.equal(dash.summary.totalDevices, 1)
    assert.equal(dash.summary.weakSignalDevices, 1)
    assert.equal(dash.summary.totalPowerW, 312.4)

    const diag = buildDiagnosticsPayload(dir)
    const serialized = JSON.stringify(diag)
    assert.equal(serialized.includes('SUPER-SECRET-PASSWORD-999'), false, 'password must never leak')
    assert.equal(serialized.includes('secret-owner@egphp.com'), false, 'email must never leak')
    assert.equal(serialized.includes(TEST_PRO_KEY), false, 'licenseKey must never leak')
    assert.equal(serialized.includes('SECRET-LAN-AES-KEY-12345'), false, 'lanKey must never leak')
    assert.equal(serialized.includes('FRIGATE-SECRET-TOKEN'), false, 'frigateInternalKey must never leak')
    assert.equal(serialized.includes('192.168.0.136'), false, 'full LAN IP must be masked')
    assert.equal(diag.devices[0].deviceIdSuffix, '8c89')
    assert.equal(diag.devices[0].hasPinnedIp, true)
  })
})
