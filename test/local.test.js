import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import http from 'node:http'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const { HapStatusError, HAPStatus } = createRequire('/usr/local/lib/node_modules/homebridge/package.json')('@homebridge/hap-nodejs')
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { CloudLink } from '../lib/cloud.js'
import { readCloudControl, writeCloudControl } from '../lib/cloud-control.js'
import { openSeal, seal } from '../lib/crypto.js'
import {
  ActivityHistory,
  backfillFromHomebridgeLog,
  describeExternalActor,
  describeHapActor,
  HISTORY_WINDOW_MS,
  loadHistory,
} from '../lib/history.js'
import { LanControl, switchesPayload } from '../lib/lan.js'
import { FrigateMotionController } from '../lib/motion-automation.js'
import {
  authorizeCommand,
  canonicalGrant,
  controlAllowed,
  keyHashOf,
  readLicenseEnvelope,
  saveLicenseEnvelope,
  syncLicense,
  verifyCapability,
  verifyGrant,
} from '../lib/license.js'
import plugin from '../lib/index.js'
import Platform, { loadDevices, PLATFORM_NAME, PLUGIN_NAME } from '../lib/platform.js'
import { mergeCloudDevice, sanitizeHapName } from '../lib/registry.js'

const { publicKey: testPubKey, privateKey: testPrivKey } = generateKeyPairSync('ed25519')
const TEST_PUB_PEM = testPubKey.export({ type: 'spki', format: 'pem' })
const TEST_KEY = 'REACH-PRO-1234-5678-ABCD-EF01'
const TEST_BRIDGE_ID = 'HB-A1B2C3D4E5F6010203040506'

function signTestGrant({
  bridgeId = TEST_BRIDGE_ID,
  keyHash = keyHashOf(TEST_KEY),
  plan = 'monthly',
  lifetime = false,
  paidUntil = null,
  offlineUntil = new Date(Date.now() + 14 * 86400 * 1000).toISOString(),
  cancelAtPeriodEnd = false,
  issuedAt = new Date().toISOString(),
} = {}) {
  const grant = {
    v: 3,
    bridgeId,
    keyHash,
    plan,
    lifetime,
    paidUntil,
    offlineUntil,
    cancelAtPeriodEnd,
    issuedAt,
  }
  const sig = cryptoSign(null, Buffer.from(canonicalGrant(grant), 'utf8'), testPrivKey).toString('base64url')
  return { ...grant, sig }
}

function makeLifetimeGrant(from = new Date(), extra = {}) {
  return signTestGrant({
    plan: 'lifetime',
    lifetime: true,
    paidUntil: null,
    issuedAt: from.toISOString(),
    offlineUntil: new Date(from.getTime() + 30 * 86400 * 1000).toISOString(),
    ...extra,
  })
}

function makeMonthGrant(from = new Date(), extra = {}) {
  const paidUntil = new Date(from.getTime() + 30 * 86400 * 1000).toISOString()
  const offlineUntil = new Date(from.getTime() + 14 * 86400 * 1000).toISOString()
  return signTestGrant({
    plan: 'monthly',
    lifetime: false,
    paidUntil,
    offlineUntil,
    issuedAt: from.toISOString(),
    ...extra,
  })
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const HAP_NAME_REGEX = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]*[\p{L}\p{N}])?$/u

describe('platform registration & Homebridge Verified metadata', () => {
  it('registers homebridge-ewelink-reach under the live platform alias eWeLink', () => {
    const calls = []
    plugin({
      registerPlatform(...args) {
        calls.push(args)
      },
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], 'homebridge-ewelink-reach')
    assert.equal(calls[0][0], PLUGIN_NAME)
    assert.equal(calls[0][1], 'eWeLink')
    assert.equal(calls[0][1], PLATFORM_NAME)
    assert.equal(calls[0][2], Platform)
  })

  it('meets Homebridge Verified package.json, schema, logo, and SEO requirements', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const schema = JSON.parse(readFileSync(join(root, 'config.schema.json'), 'utf8'))
    const readme = readFileSync(join(root, 'README.md'), 'utf8')

    assert.equal(pkg.name, 'homebridge-ewelink-reach')
    assert.equal(schema.pluginAlias, 'eWeLink')
    assert.equal(schema.pluginType, 'platform')
    assert.equal(Boolean(pkg.homepage && pkg.repository?.url && pkg.bugs?.url), true)
    assert.equal(Boolean(pkg.engines?.homebridge && pkg.engines?.node), true)
    assert.equal(pkg.peerDependencies?.homebridge, undefined)
    assert.equal(pkg.dependencies?.homebridge, undefined)
    assert.equal(pkg.dependencies?.['hap-nodejs'], undefined)
    assert.deepEqual(schema.schema?.required, ['name'])
    assert.equal(schema.schema?.properties?.name?.required, undefined)
    assert.equal(pkg.scripts?.preinstall, undefined)
    assert.equal(pkg.scripts?.install, undefined)
    assert.equal(pkg.scripts?.postinstall, undefined)

    for (const token of ['homebridge-plugin', 'supports-hap', 'supports-matter', 'hoobs-plugin', 'ewelink', 'sonoff', 'lan-mode', 'offline', 'cloud-fallback', 'homekit']) {
      assert.equal(pkg.keywords.includes(token), true, `missing keyword ${token}`)
    }
    assert.equal(pkg.keywords.includes('supports-matter'), true)
    assert.equal(existsSync(join(root, 'assets/logo.png')), true)
    assert.equal(existsSync(join(root, 'LICENSE')), true)
    assert.equal(readme.includes('assets/logo.png'), true)
    assert.equal(Boolean(schema.schema?.properties?.licenseKey), true)
    assert.equal(pkg.displayName.includes('eWeLink Local'), false)
  })

  it('fails fast gracefully when Homebridge passes missing config', () => {
    const warnings = []
    const api = { on() {} }
    const log = Object.assign(() => {}, { warn: (m) => warnings.push(m) })
    const p = new Platform(log, null, api)
    assert.equal(p.devices.length, 0)
    assert.equal(warnings.length, 1)
    assert.equal(/^HB-[A-F0-9]{24}$/.test(p.bridgeId()), true)
  })
})

describe('HAP-NodeJS Name sanitization & self-healing', () => {
  it('cleans trailing spaces, emoji, and invalid symbols while preserving Arabic and English names', () => {
    const cases = [
      ['Reception right ', 'Reception right'],
      ['  Bedroom   desk  ', 'Bedroom desk'],
      ['نافورة ', 'نافورة'],
      ['💡 Kitchen Switch!! ', 'Kitchen Switch'],
      ['---', 'Switch'],
      ['', 'Switch'],
    ]
    for (const [input, expected] of cases) {
      const cleaned = sanitizeHapName(input, 'Switch')
      assert.equal(cleaned, expected)
      assert.equal(HAP_NAME_REGEX.test(cleaned), true, `failed HAP regex: ${cleaned}`)
    }
  })

  it('heals cached accessories with trailing spaces in configureAccessory and persists update', async () => {
    const updated = []
    const acc = {
      UUID: 'u-1',
      context: {},
      displayName: 'Reception right ',
      _associatedHAPAccessory: { displayName: 'Reception right ' },
      services: [{
        displayName: 'Reception right ',
        characteristics: [{ displayName: 'Name', value: 'Reception right ' }],
      }],
      getService() {
        return {
          setCharacteristic() { return this },
          getCharacteristic() { return { onSet() {}, value: false, updateValue() {} } },
        }
      },
    }
    let launch
    const dir = mkdtempSync(join(tmpdir(), 'reach-heal-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [{ deviceId: 'd1', name: 'Reception right ', uiid: 138, ip: '192.168.0.178', lanKey: 'k', channels: 1, names: {}, outlets: [] }],
    }))
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate: () => 'u-1' },
        Categories: { SWITCH: 8, SENSOR: 10 },
        Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
      },
      updatePlatformAccessories(list) { updated.push(...list) },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }
    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const p = new Platform(log, { licenseKey: TEST_KEY }, api, { registryPath, monitor: false })
    p.configureAccessory(acc)
    await launch()

    assert.equal(acc.displayName, 'Reception right')
    assert.equal(acc._associatedHAPAccessory.displayName, 'Reception right')
    assert.equal(acc.services[0].displayName, 'Reception right')
    assert.equal(acc.services[0].characteristics[0].value, 'Reception right')
    assert.equal(p.devices[0].name, 'Reception right')
    assert.equal(updated.length, 1)
  })

  it('derives multi-channel count and sanitizes name on newly discovered cloud devices', () => {
    const merged = mergeCloudDevice(
      { deviceId: 'm1', name: 'Master ', channels: 1, names: {}, outlets: [] },
      {
        deviceid: 'm1',
        name: 'Master Room ',
        extra: { uiid: 140 },
        params: { switches: [{ switch: 'off', outlet: 0 }, { switch: 'off', outlet: 1 }, { switch: 'on', outlet: 2 }] },
      },
    )
    assert.equal(merged.name, 'Master Room')
    assert.equal(merged.channels, 3)
  })
})

describe('seal', () => {
  it('round-trips a switch body', () => {
    const sealed = seal('device-key', { switch: 'on' })
    assert.deepEqual(openSeal('device-key', sealed.data, sealed.iv), { switch: 'on' })
  })
})

describe('switches payload', () => {
  it('emits only the explicitly commanded channel and never pads untouched channels from cached state', () => {
    const payload = switchesPayload(
      { channels: 3, outlets: ['on', 'off', 'on'] },
      new Map([[1, 'off']]),
    )
    assert.deepEqual(payload, [{ switch: 'off', outlet: 1 }])
  })

  it('emits multiple channels only when multiple channels are batched together', () => {
    const payload = switchesPayload(
      { channels: 3, outlets: ['on', 'off', 'on', 'off'] },
      new Map([[1, 'off'], [2, 'off']]),
    )
    assert.deepEqual(payload, [
      { switch: 'off', outlet: 1 },
      { switch: 'off', outlet: 2 },
    ])
  })

  it('sends only the changed channel when others are unknown', () => {
    const payload = switchesPayload({ channels: 3, outlets: [] }, new Map([[0, 'off']]))
    assert.deepEqual(payload, [{ switch: 'off', outlet: 0 }])
  })
})

describe('registry & storagePath compliance', () => {
  it('boots from the local file when the cloud is not asked', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ewelink-reach-'))
    const path = join(dir, 'registry.json')
    const devices = loadDevices({}, {
      registryPath: path,
      loadRegistry: () => [],
      importFromAccessoryCache: () => [{
        deviceId: 'abc',
        name: 'Kitchen ',
        uiid: 138,
        lanKey: 'k',
        ip: '192.168.0.5',
        channels: 1,
        names: {},
        outlets: [],
      }],
      saveRegistry: (_path, saved) => {
        assert.equal(saved[0].name, 'Kitchen ')
      },
    })
    assert.equal(devices[0].deviceId, 'abc')
    assert.equal(devices[0].name, 'Kitchen')
    assert.equal(devices.length, 1)
  })
})

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

describe('LAN & Cloud runtime safety', () => {
  it('decrypts a command and does not wait on a different device', async () => {
    let kitchenBody
    const control = new LanControl({
      timeoutMs: 200,
      postJson: (ip, _path, body) => {
        if (ip === '10.0.0.2') return new Promise(() => {})
        kitchenBody = body
        return Promise.resolve({ error: 0 })
      },
    })
    control.remember({ deviceId: 'slow', name: 'Slow', uiid: 1, ip: '10.0.0.2', lanKey: 'slow-key', channels: 1, outlets: [] })
    control.remember({ deviceId: 'kitchen', name: 'Kitchen', uiid: 138, ip: '10.0.0.3', lanKey: 'kitchen-key', channels: 1, outlets: [] })
    const slow = control.sendSwitch('slow', 0, true)
    const kitchen = await control.sendSwitch('kitchen', 0, false)
    assert.equal(kitchen, true)
    const opened = openSeal('kitchen-key', kitchenBody.data, kitchenBody.iv)
    assert.deepEqual(opened.switches, [{ switch: 'off', outlet: 0 }])
    await assert.rejects(slow, /timeout|ETIMEDOUT/)
  })

  it('enforces capability token directly inside LanControl and CloudLink when requireCapability is enabled', async () => {
    const lan = new LanControl({ requireCapability: true, postJson: async () => ({ error: 0 }) })
    lan.remember({ deviceId: 'd1', name: 'Door', uiid: 1, ip: '10.0.0.4', lanKey: 'k', channels: 1, outlets: [] })
    await assert.rejects(() => lan.sendSwitch('d1', 0, true, null), /unauthorized capability/)
    await assert.rejects(() => lan.sendAll('d1', true, { fake: true }), /unauthorized capability/)

    const cloud = new CloudLink({ requireCapability: true })
    await assert.rejects(() => cloud.updateDevice({ deviceId: 'd1' }, { switch: 'on' }, null), /unauthorized capability/)

    const grant = makeLifetimeGrant()
    const cap = authorizeCommand(grant, 'd1', new Date(), {
      publicKeyPem: TEST_PUB_PEM,
      expectedBridgeId: TEST_BRIDGE_ID,
      expectedKeyHash: keyHashOf(TEST_KEY),
    })
    assert.equal(verifyCapability(cap, 'd1'), true)
    assert.equal(verifyCapability(cap, 'other-device'), false)
    assert.equal(await lan.sendSwitch('d1', 0, true, cap), true)
  })

  it('generates distinct 13-digit monotonic sequence ids compatible with BL602/MINIR4 firmware and closes cleanly', async () => {
    const cloud = new CloudLink({ log: () => {} })
    const lan = new LanControl({ log: () => {} })
    const c1 = cloud.nextSequence()
    const c2 = cloud.nextSequence()
    const l1 = lan.nextSequence()
    const l2 = lan.nextSequence()
    assert.notEqual(c1, c2)
    assert.notEqual(l1, l2)
    assert.match(c1, /^\d{13}$/)
    assert.match(c2, /^\d{13}$/)
    assert.match(l1, /^\d{13}$/)
    assert.match(l2, /^\d{13}$/)
    await cloud.close()
    assert.equal(cloud.closed, true)
  })

  it('retries a reset and then succeeds for that device only', async () => {
    let calls = 0
    const control = new LanControl({
      timeoutMs: 200,
      postJson: () => {
        calls += 1
        if (calls === 1) {
          const error = new Error('reset')
          error.code = 'ECONNRESET'
          throw error
        }
        return Promise.resolve({ error: 0 })
      },
    })
    control.remember({ deviceId: 'basic', name: 'Door', uiid: 1, ip: '10.0.0.4', lanKey: 'basic-key', channels: 1, outlets: [] })
    assert.equal(await control.sendSwitch('basic', 0, true), true)
    assert.equal(calls, 2)
  })

  it('applies a TXT advertisement and updates pinned IP without a cloud round-trip', () => {
    const seen = []
    const control = new LanControl({ onUpdate: (id, params) => seen.push([id, params]) })
    control.remember({ deviceId: 'abc', name: 'Door', uiid: 1, ip: '192.168.0.10', lanKey: 'device-key', channels: 1, outlets: [] })
    const sealed = seal('device-key', { switch: 'on' })
    control.consume({
      address: '192.168.0.29',
      answers: [{
        type: 'TXT',
        name: 'eWeLink_abc._ewelink._tcp.local',
        data: [
          Buffer.from('id=abc'),
          Buffer.from(`iv=${sealed.iv}`),
          Buffer.from(`data1=${sealed.data}`),
        ],
      }],
    })
    const state = seen.find(([, params]) => params.switch)
    assert.equal(state[0], 'abc')
    assert.equal(state[1].switch, 'on')
    assert.equal(control.devices.get('abc').ip, '192.168.0.29')
  })

  it('captures sender IP from multicast-dns rinfo and SRV/A targets when packet.address is absent', () => {
    const seen = []
    const control = new LanControl({ onUpdate: (id, params) => seen.push([id, params]) })
    control.remember({ deviceId: '10022e8c89', name: 'kitchen', uiid: 138, ip: null, lanKey: 'k-key', channels: 4, outlets: [] })
    const sealed = seal('k-key', { switches: [{ switch: 'on', outlet: 0 }] })
    control.consume(
      {
        answers: [
          {
            type: 'SRV',
            name: 'eWeLink_10022e8c89._ewelink._tcp.local',
            data: { port: 8081, target: 'eWeLink_10022e8c89.local' },
          },
          {
            type: 'TXT',
            name: 'eWeLink_10022e8c89._ewelink._tcp.local',
            data: [
              Buffer.from('id=10022e8c89'),
              Buffer.from(`iv=${sealed.iv}`),
              Buffer.from(`data1=${sealed.data}`),
            ],
          },
        ],
      },
      { address: '192.168.0.136' },
    )
    assert.equal(control.devices.get('10022e8c89').ip, '192.168.0.136')
    assert.equal(seen.some(([id, p]) => id === '10022e8c89' && p.ip === '192.168.0.136'), true)
  })
})

describe('cloud loss', () => {
  it('resolves instead of throwing when login cannot reach the internet', async () => {
    const cloud = new CloudLink({
      username: 'person@example.com',
      password: 'secret',
      log: () => {},
      fetch: async () => {
        throw new Error('ENOTFOUND')
      },
    })
    const up = await cloud.start()
    assert.equal(up, false)
    assert.equal(cloud.up, false)
    cloud.markDown('cloud socket closed')
    cloud.markDown('cloud socket closed')
    assert.equal(cloud.up, false)
    await cloud.stop()
  })
})

describe('http device', () => {
  it('accepts the encrypted body the switches speak', async () => {
    let seen
    const server = await listen((request, response) => {
      const chunks = []
      request.on('data', (chunk) => chunks.push(chunk))
      request.on('end', () => {
        seen = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        response.end(JSON.stringify({ error: 0 }))
      })
    })
    const { port } = server.address()
    const control = new LanControl({
      postJson: async (_ip, path, body) => {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        return response.json()
      },
    })
    control.remember({
      deviceId: 'four',
      name: 'Master',
      uiid: 140,
      ip: '127.0.0.1',
      lanKey: 'four-key',
      channels: 3,
      outlets: ['off', 'off', 'off'],
    })
    await control.sendSwitch('four', 2, true)
    const opened = openSeal('four-key', seen.data, seen.iv)
    assert.deepEqual(opened.switches, [{ switch: 'on', outlet: 2 }])
    server.close()
  })
})

function commandHarness(license, now = new Date(), extraConfig = {}, runtimeOverrides = {}) {
  const sends = []
  const dir = mkdtempSync(join(tmpdir(), 'reach-cmd-'))
  const platform = new Platform(() => {}, null, null, {
    licensePath: join(dir, 'missing-reach-license.json'),
    registryPath: join(dir, 'missing-registry.json'),
    publicKeyPem: TEST_PUB_PEM,
    bridgeId: TEST_BRIDGE_ID,
    ...runtimeOverrides,
  })
  platform.api = { hap: { HapStatusError, HAPStatus } }
  platform.license = license
  platform.highWaterMs = 0
  platform.now = () => now
  platform.config = {
    licenseKey: TEST_KEY,
    autoDiscoverIps: false,
    ...extraConfig,
  }
  platform.lan = {
    sendSwitch: async (_id, _outlet, _on, cap) => {
      if (!verifyCapability(cap, _id)) throw new Error('missing capability')
      sends.push('lan')
      return true
    },
    sendAll: async (_id, _on, cap) => {
      if (!verifyCapability(cap, _id)) throw new Error('missing capability')
      sends.push('all')
      return true
    },
    reprobeDevice: () => {},
  }
  platform.cloud = {
    up: true,
    updateDevice: async (dev, _params, cap) => {
      if (!verifyCapability(cap, dev.deviceId)) throw new Error('missing capability')
      sends.push('cloud')
    },
  }
  platform.log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
  return { platform, sends, dir }
}

const door = { deviceId: 'door-1', name: 'Door', uiid: 1, channels: 1 }

async function onSetHandle({ lan, cloudUp, cloudUpdate, license }) {
  const sends = []
  const handlers = []
  const generate = (seed) => `onset-${seed}`
  const deviceId = 'desk-1'
  let charObj
  const service = {
    setCharacteristic() { return service },
    getCharacteristic() {
      charObj = {
        onSet(fn) { handlers.push(fn) },
        value: false,
        statusCode: 0,
        updateValue(v) {
          if (v instanceof Error) this.statusCode = v.hapStatus || -70402
          else { this.value = v; this.statusCode = 0 }
        },
      }
      return charObj
    },
  }
  const cached = {
    UUID: generate(`${deviceId}SWX`),
    plugin: '@homebridge-plugins/homebridge-ewelink',
    platform: 'eWeLink',
    displayName: 'Bedroom desk',
    context: {},
    getService() { return service },
    addService() { throw new Error('cached service was recreated') },
  }
  let launch
  const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
  const dir = mkdtempSync(join(tmpdir(), 'reach-onset-'))
  const api = {
    user: { storagePath: () => dir },
    hap: {
      uuid: { generate },
      Categories: { SWITCH: 8, SENSOR: 10 },
      Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
      Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
      HapStatusError,
      HAPStatus,
    },
    platformAccessory: class {
      constructor(name, id) {
        this.displayName = name
        this.UUID = id
        this.context = {}
      }
    },
    registerPlatformAccessories() {},
    unregisterPlatformAccessories() {},
    on(event, fn) {
      if (event === 'didFinishLaunching') launch = fn
    },
  }
  const registryPath = join(dir, 'registry.json')
  writeFileSync(registryPath, JSON.stringify({
    devices: [{
      deviceId,
      name: 'Bedroom desk',
      uiid: 1,
      model: 'BASIC',
      ip: '10.0.0.9',
      lanKey: 'test-key',
      channels: 1,
      names: {},
      outlets: [],
    }],
  }))
  const platform = new Platform(log, {
    licenseKey: TEST_KEY,
    autoDiscoverIps: false,
  }, api, {
    registryPath,
    licensePath: join(dir, 'missing-license.json'),
    publicKeyPem: TEST_PUB_PEM,
    bridgeId: TEST_BRIDGE_ID,
    monitor: false,
  })
  platform.configureAccessory(cached)
  await launch()
  platform.license = license
  platform.lan.sendSwitch = async (...args) => {
    if (!verifyCapability(args[3], args[0])) throw new Error('missing capability')
    sends.push(['lan', ...args])
    return lan(...args)
  }
  platform.lan.sendAll = platform.lan.sendSwitch
  platform.cloud = {
    up: cloudUp,
    updateDevice: async (...args) => {
      if (!verifyCapability(args[2], args[0].deviceId)) throw new Error('missing capability')
      sends.push(['cloud', ...args])
      return cloudUpdate(...args)
    },
  }
  return { run: (value) => handlers[0](value), sends, platform, characteristic: charObj }
}

function assertCommunicationFailure(error) {
  assert.equal(error instanceof HapStatusError, true)
  assert.equal(error.hapStatus, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  assert.equal(error.hapStatus, -70402)
  return true
}

describe('On set handler', () => {
  it('rejects a hung switch with a handled status before the slow warning', async () => {
    for (const runNumber of [1, 2]) {
      const handle = await onSetHandle({
        lan: () => new Promise(() => {}),
        cloudUp: false,
        cloudUpdate: async () => { throw new Error('cloud down') },
        license: makeLifetimeGrant(),
      })
      const started = Date.now()
      await assert.rejects(() => handle.run(true), assertCommunicationFailure)
      const elapsed = Date.now() - started
      assert.equal(elapsed < 3000, true, `run ${runNumber} took ${elapsed}`)
      assert.deepEqual(handle.sends.filter((entry) => entry[0] === 'cloud'), [])
    }
  })

  it('resolves when the LAN send answers', async () => {
    const handle = await onSetHandle({
      lan: async () => true,
      cloudUp: false,
      cloudUpdate: async () => { throw new Error('unused') },
      license: makeLifetimeGrant(),
    })
    await handle.run(true)
    assert.equal(handle.sends[0][0], 'lan')
    assert.equal(handle.sends.some((entry) => entry[0] === 'cloud'), false)
  })

  it('resolves through the cloud when the LAN misses and the cloud accepts', async () => {
    const handle = await onSetHandle({
      lan: async () => { throw new Error('lan miss') },
      cloudUp: true,
      cloudUpdate: async () => true,
      license: makeLifetimeGrant(),
    })
    await handle.run(false)
    assert.equal(handle.sends.some((entry) => entry[0] === 'lan'), true)
    assert.equal(handle.sends.some((entry) => entry[0] === 'cloud'), true)
  })

  it('rejects a cloud update error with a handled status after the LAN misses', async () => {
    for (const message of ['cloud down', 'cloud 400']) {
      const handle = await onSetHandle({
        lan: async () => { throw new Error('lan miss') },
        cloudUp: true,
        cloudUpdate: async () => { throw new Error(message) },
        license: makeLifetimeGrant(),
      })
      const started = Date.now()
      await assert.rejects(() => handle.run(true), (error) => {
        assert.equal(error instanceof HapStatusError, true)
        assert.equal(error.hapStatus, -70402)
        assert.equal(error.message === message, false)
        return true
      })
      assert.equal(Date.now() - started < 3000, true)
      assert.equal(handle.sends.some((entry) => entry[0] === 'cloud'), true)
    }
  })

  it('allows Free Core manual Apple Home switching without a license key while blocking Pro automations', async () => {
    const handle = await onSetHandle({
      lan: async () => true,
      cloudUp: true,
      cloudUpdate: async () => true,
      license: null,
    })
    await handle.run(true)
    assert.equal(handle.sends.length, 1)
    assert.equal(handle.sends[0][0], 'lan')

    handle.sends.length = 0
    await assert.rejects(
      () => handle.platform.command(handle.platform.devices[0], 'single', true, {
        direction: 'internal',
        source: 'frigate_motion',
        actor: 'Frigate Motion (cam)',
      }),
      assertCommunicationFailure,
    )
    assert.deepEqual(handle.sends, [])
  })
})

describe('Ed25519 v3 red-team anti-bypass & Reach Pro automation gate', () => {
  const proMotionOrigin = { direction: 'internal', source: 'frigate_motion', actor: 'Frigate Motion (cam)' }

  it('blocks config.json publicKeyPem/licensePath injection attempt (zero config bypass)', async () => {
    const { publicKey: attackerPub, privateKey: attackerPriv } = generateKeyPairSync('ed25519')
    const attackerPem = attackerPub.export({ type: 'spki', format: 'pem' })
    const attackerDir = mkdtempSync(join(tmpdir(), 'reach-attacker-'))
    const attackerFile = join(attackerDir, 'forged.json')

    // Attacker signs their own lifetime v3 grant with their own Ed25519 keypair
    const fakeGrant = {
      v: 3,
      bridgeId: TEST_BRIDGE_ID,
      keyHash: keyHashOf(TEST_KEY),
      plan: 'lifetime',
      lifetime: true,
      paidUntil: null,
      offlineUntil: '2099-01-01T00:00:00Z',
      cancelAtPeriodEnd: false,
      issuedAt: new Date().toISOString(),
    }
    fakeGrant.sig = cryptoSign(null, Buffer.from(canonicalGrant(fakeGrant), 'utf8'), attackerPriv).toString('base64url')
    saveLicenseEnvelope(attackerFile, fakeGrant)

    // Attacker puts publicKeyPem & licensePath inside config.json — Platform MUST ignore them!
    const run = commandHarness(fakeGrant, new Date(), {
      publicKeyPem: attackerPem,
      licensePath: attackerFile,
      licenseApiUrl: 'http://127.0.0.1:9/bypass',
    }, {
      // Production Platform uses DEFAULT_PUBLIC_KEY (no runtime override)
      publicKeyPem: undefined,
    })
    assert.equal(run.platform.isProActive(), false)
    await assert.rejects(() => run.platform.command(door, 'single', true, proMotionOrigin), assertCommunicationFailure)
    assert.deepEqual(run.sends, [])
  })

  it('blocks Pro automations when licenseKey is omitted in config.json even if a valid license.json exists on disk', async () => {
    const validGrant = makeLifetimeGrant()
    const noKey = commandHarness(validGrant, new Date(), { licenseKey: '' })
    assert.equal(noKey.platform.isProActive(), false)
    await assert.rejects(() => noKey.platform.command(door, 'single', true, proMotionOrigin), assertCommunicationFailure)
    assert.deepEqual(noKey.sends, [])
  })

  it('blocks wildcard bridgeId, wrong bridgeId, tampered fields, expired offline lease, and clock rollback', async () => {
    // Wildcard bridgeId '*' rejected in v3
    const wildcard = makeLifetimeGrant(new Date(), { bridgeId: '*' })
    assert.equal(verifyGrant(wildcard, { publicKeyPem: TEST_PUB_PEM, strict: true, expectedBridgeId: TEST_BRIDGE_ID, expectedKeyHash: keyHashOf(TEST_KEY) }), false)

    // Wrong bridgeId (copied license.json to another Mac/Pi)
    const otherBridge = makeLifetimeGrant(new Date(), { bridgeId: 'HB-000000000000000000000000' })
    const wrongBridgeRun = commandHarness(otherBridge)
    assert.equal(wrongBridgeRun.platform.isProActive(), false)
    await assert.rejects(() => wrongBridgeRun.platform.command(door, 'single', true, proMotionOrigin), assertCommunicationFailure)

    // Tampered paidUntil or lifetime
    const edited = makeMonthGrant(new Date())
    edited.lifetime = true
    assert.equal(controlAllowed(edited, new Date(), { publicKeyPem: TEST_PUB_PEM }), false)

    // Expired offlineUntil lease (even on lifetime grant if revoked & offline > 30 days)
    const staleLifetime = makeLifetimeGrant(new Date('2026-01-01T00:00:00Z'))
    assert.equal(
      controlAllowed(staleLifetime, new Date('2026-03-01T00:00:00Z'), {
        publicKeyPem: TEST_PUB_PEM,
        expectedBridgeId: TEST_BRIDGE_ID,
        expectedKeyHash: keyHashOf(TEST_KEY),
      }),
      false,
    )

    // Clock rollback blocked by highWaterMs or diskMtimeMs
    const month = makeMonthGrant(new Date('2026-01-01T00:00:00Z'))
    assert.equal(
      controlAllowed(month, new Date('2026-01-05T00:00:00Z'), {
        publicKeyPem: TEST_PUB_PEM,
        diskMtimeMs: Date.parse('2026-02-15T00:00:00Z'),
      }),
      false,
    )
  })

  it('purges cached offline grant immediately on server 403/revocation while preserving it on network outage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-purge-'))
    const licPath = join(dir, 'license.json')
    const validGrant = makeLifetimeGrant()
    saveLicenseEnvelope(licPath, validGrant)

    // 1) Network outage -> keeps valid offline grant untouched
    const offlinePlatform = new Platform(
      Object.assign(() => {}, { info() {}, warn() {}, error() {} }),
      { licenseKey: TEST_KEY },
      { on() {}, hap: { HapStatusError, HAPStatus } },
      {
        licensePath: licPath,
        publicKeyPem: TEST_PUB_PEM,
        bridgeId: TEST_BRIDGE_ID,
        fetchImpl: async () => { throw new Error('ENOTFOUND') },
      },
    )
    offlinePlatform.license = validGrant
    await offlinePlatform.refreshLicense()
    assert.notEqual(offlinePlatform.license, null)
    assert.notEqual(readLicenseEnvelope(licPath).grant, null)

    // 2) Server explicit revocation / 403 bridge_limit_exceeded -> wipes memory & disk grant!
    const revokedPlatform = new Platform(
      Object.assign(() => {}, { info() {}, warn() {}, error() {} }),
      { licenseKey: TEST_KEY },
      { on() {}, hap: { HapStatusError, HAPStatus } },
      {
        licensePath: licPath,
        publicKeyPem: TEST_PUB_PEM,
        bridgeId: TEST_BRIDGE_ID,
        fetchImpl: async () => ({
          ok: false,
          status: 403,
          json: async () => ({ ok: false, active: false, revoked: true, error: 'bridge_limit_exceeded' }),
        }),
      },
    )
    revokedPlatform.license = validGrant
    await revokedPlatform.refreshLicense()
    assert.equal(revokedPlatform.license, null)
    assert.equal(readLicenseEnvelope(licPath).grant, null)
  })

  it('keeps paid Pro month active until paidUntil after cancel, then stops Pro automations while keeping Free Core manual switching active', async () => {
    const base = new Date('2026-01-15T00:00:00Z')
    const canceled = makeMonthGrant(base, {
      cancelAtPeriodEnd: true,
      offlineUntil: '2026-02-20T00:00:00Z',
    })
    const during = commandHarness(canceled, new Date('2026-02-01T00:00:00Z'))
    assert.equal(await during.platform.command(door, 'single', true, proMotionOrigin), undefined)
    assert.deepEqual(during.sends, ['lan'])

    const after = commandHarness(canceled, new Date('2026-03-01T00:00:00Z'))
    await assert.rejects(() => after.platform.command(door, 'single', false, proMotionOrigin), assertCommunicationFailure)
    assert.deepEqual(after.sends, [])

    // Manual Free Core switching stays active even after Pro expires
    assert.equal(await after.platform.command(door, 'single', false), undefined)
    assert.deepEqual(after.sends, ['lan'])
  })

  it('verifies synced Ed25519 v3 grant from server and rejects forged server response', async () => {
    const validGrant = makeLifetimeGrant()
    const ok = await syncLicense({
      licenseKey: TEST_KEY,
      bridgeId: TEST_BRIDGE_ID,
      publicKeyPem: TEST_PUB_PEM,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, active: true, status: 'lifetime', grant: validGrant }),
      }),
    })
    assert.equal(ok.ok, true)
    assert.equal(ok.active, true)

    const forged = { ...validGrant, offlineUntil: '2099-01-01T00:00:00Z' }
    const bad = await syncLicense({
      licenseKey: TEST_KEY,
      bridgeId: TEST_BRIDGE_ID,
      publicKeyPem: TEST_PUB_PEM,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, active: true, status: 'lifetime', grant: forged }),
      }),
    })
    assert.equal(bad.ok, false)
    assert.equal(bad.reason, 'invalid_signature')
  })

  it('sends after a signed lifetime grant and a signed monthly grant', async () => {
    const life = commandHarness(makeLifetimeGrant())
    await life.platform.command(door, 'single', true)
    assert.deepEqual(life.sends, ['lan'])

    const month = commandHarness(makeMonthGrant(new Date()))
    await month.platform.command(door, 'single', false)
    assert.deepEqual(month.sends, ['lan'])
  })
})

describe('cached home identity', () => {
  it('reuses cached accessory UUIDs and does not register or remove them', async () => {
    const registered = []
    const removed = []
    const generate = (seed) => `fixture-${seed}`
    const deviceId = 'dev-door'
    const uuid = generate(`${deviceId}SWX`)
    const characteristic = {
      onSet() {},
      value: false,
      updateValue() {},
    }
    const service = {
      setCharacteristic() { return service },
      getCharacteristic() { return characteristic },
    }
    const cached = {
      UUID: uuid,
      plugin: '@homebridge-plugins/homebridge-ewelink',
      platform: 'eWeLink',
      displayName: 'Door',
      context: { deviceId },
      getService() { return service },
      addService() { throw new Error('cached service was recreated') },
    }
    let launch
    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const dir = mkdtempSync(join(tmpdir(), 'reach-identity-'))
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate },
        Categories: { SWITCH: 8, SENSOR: 10 },
        Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
      },
      platformAccessory: class {
        constructor(name, id) {
          this.displayName = name
          this.UUID = id
          this.context = {}
        }
      },
      registerPlatformAccessories(...args) { registered.push(args) },
      unregisterPlatformAccessories(...args) { removed.push(args) },
      on(event, fn) {
        if (event === 'didFinishLaunching') launch = fn
      },
    }
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [{
        deviceId,
        name: 'Door',
        uiid: 1,
        model: 'BASIC',
        ip: '10.0.0.8',
        lanKey: 'test-key',
        channels: 1,
        names: {},
        outlets: [],
      }],
    }))
    const platform = new Platform(log, {}, api, {
      registryPath,
      licensePath: join(dir, 'missing-license.json'),
      monitor: false,
    })
    platform.configureAccessory(cached)
    await launch()
    assert.equal(platform.cached.get(uuid), cached)
    assert.equal(cached.plugin, '@homebridge-plugins/homebridge-ewelink')
    assert.equal(cached.platform, 'eWeLink')
    assert.deepEqual(registered, [])
    assert.deepEqual(removed, [])
  })

  it('does not register a device that is not already in the Home cache', async () => {
    const registered = []
    const generate = (seed) => `fixture-${seed}`
    const deviceId = 'dev-door'
    const uuid = generate(`${deviceId}SWX`)
    const service = {
      setCharacteristic() { return service },
      getCharacteristic() { return { onSet() {}, value: false, updateValue() {} } },
    }
    const cached = {
      UUID: uuid,
      plugin: '@homebridge-plugins/homebridge-ewelink',
      platform: 'eWeLink',
      displayName: 'Door',
      context: {},
      getService() { return service },
      addService() { throw new Error('cached service was recreated') },
    }
    let launch
    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const dir = mkdtempSync(join(tmpdir(), 'reach-extra-'))
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate },
        Categories: { SWITCH: 8, SENSOR: 10 },
        Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
      },
      platformAccessory: class {
        constructor(name, id) {
          this.displayName = name
          this.UUID = id
          this.context = {}
        }
      },
      registerPlatformAccessories(...args) { registered.push(args) },
      unregisterPlatformAccessories() {},
      on(event, fn) {
        if (event === 'didFinishLaunching') launch = fn
      },
    }
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [
        { deviceId, name: 'Door', uiid: 1, model: 'BASIC', ip: '10.0.0.8', lanKey: 'test-key', channels: 1, names: {}, outlets: [] },
        { deviceId: 'zb-bridge', name: 'ZBBridge-P', uiid: 66, model: 'ZBBridge', ip: null, lanKey: 'bridge-key', channels: 1, names: {}, outlets: [] },
      ],
    }))
    const platform = new Platform(log, {}, api, {
      registryPath,
      licensePath: join(dir, 'missing-license.json'),
      monitor: false,
    })
    platform.configureAccessory(cached)
    await launch()
      assert.deepEqual(registered, [])
    assert.equal(platform.cached.has(generate('zb-bridgeSWX')), false)
  })
})

describe('Apple Home recovery, Cloud budget & Always-On switches', () => {
  it('leaves budget for Cloud fallback when LAN hangs completely and clears sticky HAP statusCode', async () => {
    const handle = await onSetHandle({
      lan: () => new Promise(() => {}),
      cloudUp: true,
      cloudUpdate: async () => {
        await new Promise((r) => setTimeout(r, 150))
        return true
      },
      license: makeLifetimeGrant(),
    })
    const t0 = Date.now()
    await handle.run(true)
    const elapsed = Date.now() - t0
    assert.equal(elapsed < 2500, true, `expected <2500ms, got ${elapsed}ms`)
    assert.equal(handle.sends.some((s) => s[0] === 'cloud'), true)
  })

  it('clears sticky HAP statusCode in setChar even when boolean value matches', () => {
    let updates = 0
    const dir = mkdtempSync(join(tmpdir(), 'reach-sticky-'))
    const p = new Platform(() => {}, { licenseKey: TEST_KEY }, null, {
      registryPath: join(dir, 'reg.json'),
      licensePath: join(dir, 'lic.json'),
    })
    const char = {
      value: false,
      statusCode: -70402,
      updateValue(v) {
        this.value = v
        this.statusCode = 0
        updates += 1
      },
    }
    p.live.set('d1:single', char)
    p.setChar('d1:single', false)
    assert.equal(updates, 1)
    assert.equal(char.statusCode, 0)
  })

  it('automatically restores Always-On switches (Bathroom & kitchen) when turned off externally or via HomeKit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-always-on-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [
        { deviceId: '1002321ccc', name: 'Bathroom', uiid: 1, model: 'BASICR2', ip: '192.168.0.170', lanKey: 'b-key', channels: 1, names: {}, outlets: ['on'] },
        { deviceId: '10022e8c89', name: 'kitchen', uiid: 138, model: 'MINIR4', ip: '192.168.0.136', lanKey: 'k-key', channels: 4, names: {}, outlets: ['on'] },
      ],
    }))
    const charByUuid = new Map()
    const handlersByUuid = new Map()
    const generate = (seed) => `ao-${seed}`
    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate },
        Categories: { SWITCH: 8, SENSOR: 10 },
        Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
        HapStatusError,
        HAPStatus,
      },
      platformAccessory: class {
        constructor(name, id) {
          this.displayName = name
          this.UUID = id
          this.context = {}
        }
        getService(type) {
          if (type === 'Info') return { setCharacteristic() { return this } }
          let c = charByUuid.get(this.UUID)
          if (!c) {
            c = {
              value: false,
              onGet() {},
              onSet(fn) { handlersByUuid.set(this.uuid, fn) },
              updateValue(v) { this.value = v },
              uuid: this.UUID,
            }
            charByUuid.set(this.UUID, c)
          }
          return { getCharacteristic: () => c }
        }
      },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }
    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const p = new Platform(log, {
      licenseKey: TEST_KEY,
      autoDiscoverIps: false,
      alwaysOnDevices: ['Bathroom', 'kitchen'],
    }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      monitor: false,
    })
    await launch()
    p.license = makeLifetimeGrant()
    const lanCalls = []
    p.lan.sendSwitch = async (id, outlet, on, cap) => {
      assert.equal(verifyCapability(cap, id), true)
      lanCalls.push([id, outlet, on])
      return true
    }

    // 1) HomeKit scene tries to turn Bathroom OFF -> keeps relay ON and snaps characteristic to true
    const bathUuid = generate('1002321cccSWX')
    await handlersByUuid.get(bathUuid)(false)
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(charByUuid.get(bathUuid).value, true)
    assert.equal(lanCalls.some(([id, , on]) => id === '1002321ccc' && on === true), true)

    // 2) External physical/cloud OFF event on kitchen -> auto-restores kitchen to ON
    lanCalls.length = 0
    p.apply('10022e8c89', { switches: [{ switch: 'off', outlet: 0 }] })
    await new Promise((r) => setTimeout(r, 500))
    assert.equal(lanCalls.some(([id, outlet, on]) => id === '10022e8c89' && outlet === 0 && on === true), true)
    assert.equal(charByUuid.get(generate('10022e8c89SWX')).value, true)
    p.shutdown()
  })

  it('marks unplugged/offline switches (Bedroom desk) as No Response (-70402) instead of showing stale ON, while keeping LAN switches online without Cloud', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-offline-desk-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [
        { deviceId: '10011f2441', name: 'Bedroom desk', uiid: 1, model: 'BASIC', ip: null, lanKey: 'd-key', channels: 1, names: {}, outlets: ['on'] },
        { deviceId: '10022e937d', name: 'Bedroom left', uiid: 138, model: 'MINIR4', ip: '192.168.0.14', lanKey: 'l-key', channels: 1, names: {}, outlets: ['on'] },
      ],
    }))

    const chars = new Map()
    const generate = (seed) => `desk-${seed}`
    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate },
        Categories: { SWITCH: 8, SENSOR: 10 },
        Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
        HapStatusError,
        HAPStatus,
      },
      platformAccessory: class {
        constructor(name, id) {
          this.displayName = name
          this.UUID = id
          this.context = {}
        }
        getService(type) {
          if (type === 'Info') return { setCharacteristic() { return this } }
          let c = chars.get(this.UUID)
          if (!c) {
            c = {
              value: false,
              statusCode: 0,
              getHandler: null,
              setHandler: null,
              onGet(fn) { this.getHandler = fn },
              onSet(fn) { this.setHandler = fn },
              updateValue(v) {
                if (v instanceof Error) {
                  this.statusCode = v.hapStatus || -70402
                } else {
                  this.value = v
                  this.statusCode = 0
                }
              },
            }
            chars.set(this.UUID, c)
          }
          return { getCharacteristic: () => c }
        }
      },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }
    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const p = new Platform(log, { licenseKey: TEST_KEY, autoDiscoverIps: false }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      backfillLogPath: null,
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      monitor: false,
    })
    await launch()
    p.lan.probeReachable = async (id) => id === '10022e937d'

    // Cloud sync reports BOTH devices online:false (e.g. Bedroom desk unplugged, Bedroom left internet-blocked but alive on LAN)
    p.mergeCloud([
      { deviceid: '10011f2441', name: 'Bedroom desk', online: false, extra: { uiid: 1 }, params: { switch: 'on' } },
      { deviceid: '10022e937d', name: 'Bedroom left', online: false, extra: { uiid: 138 }, params: { switches: [{ outlet: 0, switch: 'on' }] } },
    ])
    await new Promise((r) => setTimeout(r, 30))

    const deskChar = chars.get(generate('10011f2441SWX'))
    const leftChar = chars.get(generate('10022e937dSWX'))

    // 1) Bedroom desk is offline on BOTH Cloud & LAN -> statusCode = -70402 and onGet throws -70402.
    //    The cached value is the last known state: it is never overwritten with a fake `false` (OFF).
    assert.equal(deskChar.value, true)
    assert.equal(deskChar.statusCode, -70402)
    assert.throws(() => deskChar.getHandler(), assertCommunicationFailure)

    // 2) Bedroom left is alive on local LAN -> stays online & reports real ON state!
    assert.equal(leftChar.statusCode, 0)
    assert.equal(leftChar.getHandler(), true)

    // 3) Bedroom desk plugs back in (sysmsg online: true + switch: off) -> recovers immediately!
    p.apply('10011f2441', { online: true, switch: 'off' }, { transport: 'cloud', action: 'sysmsg' })
    assert.equal(deskChar.statusCode, 0)
    assert.equal(deskChar.getHandler(), false)
    p.shutdown()
  })
})

describe('48-hour rolling activity history (internal Apple Home vs external wall/app)', () => {
  it('records internal Apple Home actor IP/pairing role, suppresses LAN/Cloud self-echoes, and enriches external wall/app events while pruning >48h', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-history-'))
    const registryPath = join(dir, 'registry.json')
    const historyPath = join(dir, 'history.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [
        { deviceId: '10022ea08a', name: 'Reception right', uiid: 138, model: 'MINIR4', ip: '192.168.0.178', lanKey: 'r-key', channels: 1, names: {}, outlets: ['off'] },
      ],
    }))

    let currentMs = Date.parse('2026-12-08T12:00:00Z')
    let setHandler
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate: (s) => `h-${s}` },
        Categories: { SWITCH: 8, SENSOR: 10 },
        Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
        HapStatusError,
        HAPStatus,
      },
      platformAccessory: class {
        constructor(name, id) {
          this.displayName = name
          this.UUID = id
          this.context = {}
        }
        getService(type) {
          if (type === 'Info') return { setCharacteristic() { return this } }
          return {
            getCharacteristic: () => ({
              value: false,
              onGet() {},
              onSet(fn) { setHandler = fn },
              updateValue(v) { if (!(v instanceof Error)) this.value = v },
            }),
          }
        }
      },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') this._launch = fn },
    }

    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const p = new Platform(log, {
      licenseKey: TEST_KEY,
      autoDiscoverIps: false,
      clientNames: { '192.168.0.152': 'Apple TV Hub' },
    }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath,
      backfillLogPath: null,
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      monitor: false,
    })
    p.now = () => new Date(currentMs)
    await api._launch()
    p.pairedPermissions = { 'E802427B-ED43-46A7-B6B3-B26B1C81E8C7': 'admin' }
    p.license = makeLifetimeGrant(new Date(currentMs))
    p.lan.sendSwitch = async (id, _outlet, _on, cap) => {
      assert.equal(verifyCapability(cap, id), true)
      return true
    }

    // Seed an old entry from 49 hours ago -> must be pruned automatically
    p.history.record({
      ts: currentMs - (HISTORY_WINDOW_MS + 3600 * 1000),
      deviceId: '10022ea08a',
      deviceName: 'Reception right',
      state: 'on',
      direction: 'internal',
      source: 'apple_home',
      actor: 'Old 49h entry',
    })

    // 1) Internal Apple Home toggle ON with HAPConnection
    await setHandler(true, {}, {
      remoteAddress: '::ffff:192.168.0.152',
      username: 'E802427B-ED43-46A7-B6B3-B26B1C81E8C7',
    })

    // Switch echoes state over LAN mDNS 40ms later & Cloud WS 120ms later -> MUST NOT add duplicate external rows!
    currentMs += 40
    p.apply('10022ea08a', { switches: [{ outlet: 0, switch: 'on' }] }, { transport: 'lan', senderIp: '192.168.0.178' })
    currentMs += 80
    p.apply('10022ea08a', { switches: [{ outlet: 0, switch: 'on' }] }, { transport: 'cloud', userAgent: 'device' })

    assert.equal(p.history.list().length, 1)
    const internalEv = p.history.list()[0]
    assert.equal(internalEv.direction, 'internal')
    assert.equal(internalEv.source, 'apple_home')
    assert.equal(internalEv.state, 'on')
    assert.equal(internalEv.remoteIp, '192.168.0.152')
    assert.equal(internalEv.pairingRole, 'admin')
    assert.match(internalEv.actor, /Apple TV Hub/)
    assert.match(internalEv.actor, /192\.168\.0\.152/)

    // 2) 10 minutes later, someone physically presses the wall switch OFF:
    // LAN mDNS arrives first, then CoolKit WS arrives 150ms later with userAgent: 'device'
    currentMs += 10 * 60 * 1000
    p.apply('10022ea08a', { switches: [{ outlet: 0, switch: 'off' }] }, { transport: 'lan', senderIp: '192.168.0.178' })
    currentMs += 150
    p.apply('10022ea08a', { switches: [{ outlet: 0, switch: 'off' }] }, { transport: 'cloud', userAgent: 'device' })

    // 3) 5 minutes later, someone turns it ON from the eWeLink mobile app (userAgent: 'app')
    currentMs += 5 * 60 * 1000
    p.apply('10022ea08a', { switches: [{ outlet: 0, switch: 'on' }] }, { transport: 'cloud', userAgent: 'app' })

    p.shutdown()
    const saved = loadHistory(historyPath, currentMs)
    assert.equal(saved.length, 3)
    assert.equal(saved[0].direction, 'internal')
    assert.equal(saved[1].direction, 'external')
    assert.equal(saved[1].source, 'wall_switch')
    assert.equal(saved[1].state, 'off')
    assert.match(saved[1].actor, /Physical Wall Switch/)
    assert.equal(saved[2].direction, 'external')
    assert.equal(saved[2].source, 'ewelink_app')
    assert.equal(saved[2].state, 'on')
    assert.match(saved[2].actor, /eWeLink App/)
  })

  it('backfills recent 48-hour [eWeLink] events from homebridge.log while ignoring entries older than 48h', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-backfill-'))
    const logPath = join(dir, 'homebridge.log')
    const nowMs = Date.parse('2026-12-08T20:00:00Z')
    writeFileSync(logPath, [
      '[12/5/2026, 10:00:00 AM] [eWeLink] Bedroom left set on on LAN',
      '[12/8/2026, 7:35:39 PM] [eWeLink] Bedroom right set on on LAN',
      '[12/8/2026, 9:09:12 PM] [eWeLink] Bedroom desk command failed (LAN: no LAN IP, Cloud: cloud 503)',
    ].join('\n'))
    const devices = [
      { deviceId: '10022ea14c', name: 'Bedroom right' },
      { deviceId: '10011f2441', name: 'Bedroom desk' },
    ]
    const imported = backfillFromHomebridgeLog(logPath, devices, nowMs)
    assert.equal(imported.length, 2)
    assert.equal(imported[0].deviceId, '10022ea14c')
    assert.equal(imported[0].state, 'on')
    assert.equal(imported[1].deviceId, '10011f2441')
    assert.equal(imported[1].ok, false)

    // Verify helper descriptions directly
    const hapActor = describeHapActor({ remoteAddress: '192.168.0.20', username: '4DEFF3BA-1111' }, { '4DEFF3BA-1111': 'member_or_hub' })
    assert.equal(hapActor.pairingRole, 'member_or_hub')
    const extActor = describeExternalActor({ transport: 'cloud', userAgent: 'device', senderIp: '192.168.0.14' })
    assert.equal(extActor.source, 'wall_switch')
    const memHist = new ActivityHistory({ path: null, now: () => nowMs })
    memHist.record({ deviceName: 'Door', state: 'on', direction: 'internal' })
    assert.equal(memHist.list().length, 1)
  })
})

describe('Phantom light turn-on, BL602 TCP health-probe & timeout desync regressions (v1.0.5)', () => {
  it('never turns untouched multi-gang channels back ON after external wall/cloud OFF, and keeps LanControl outlets coherent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-phantom-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [{
        deviceId: '1002376a7f',
        name: 'Master top',
        uiid: 140,
        model: 'CK-BL602-4SW-HS-03(140)',
        ip: '192.168.0.161',
        lanKey: '75d96eb4-c02f-4c93-bc1c-b8cad98ee71d',
        channels: 3,
        names: { '1': 'Master top SW1', '2': 'Master top SW2', '3': 'Master top SW3' },
        outlets: ['on', 'off', 'off'],
      }],
    }))

    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate: (s) => `ph-${s}` },
        Categories: { SWITCH: 8, SENSOR: 10 },
        Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
        HapStatusError,
        HAPStatus,
      },
      platformAccessory: class {
        constructor(name, id) { this.displayName = name; this.UUID = id; this.context = {} }
        getService(type) {
          if (type === 'Info') return { setCharacteristic() { return this } }
          return { getCharacteristic: () => ({ value: false, onGet() {}, onSet() {}, updateValue(v) { this.value = v } }) }
        }
      },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }
    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const p = new Platform(log, { licenseKey: TEST_KEY, autoDiscoverIps: false }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      backfillLogPath: null,
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      monitor: false,
    })
    await launch()
    p.license = makeLifetimeGrant()

    let sentDecrypted = null
    p.lan.postJson = async (_ip, _path, body) => {
      sentDecrypted = openSeal('75d96eb4-c02f-4c93-bc1c-b8cad98ee71d', body.data, body.iv)
      return { error: 0 }
    }

    // 1) Physical wall switch turns Master top SW1 (outlet 0) OFF
    p.apply('1002376a7f', { switches: [{ outlet: 0, switch: 'off' }] }, { transport: 'lan', senderIp: '192.168.0.161' })
    assert.equal(p.lan.devices.get('1002376a7f').outlets[0], 'off')

    // 2) Apple Home commands Master top SW2 (outlet 1) OFF -> MUST NOT include outlet 0 = 'on'!
    await p.command(p.deviceById('1002376a7f'), 1, false)
    assert.deepEqual(sentDecrypted, { switches: [{ switch: 'off', outlet: 1 }] })
    p.shutdown()
  })

  it('aborts timed-out LAN HTTP socket, clears internal echo suppression, and reconciles HAP characteristic after -70402 failure', async () => {
    let serverSocketAborted = false
    const server = await listen((req, _res) => {
      req.on('close', () => {
        if (!req.complete || !_res.writableEnded) serverSocketAborted = true
      })
      // Hang intentionally beyond lanTimeoutMs
    })
    const { port } = server.address()

    const dir = mkdtempSync(join(tmpdir(), 'reach-abort-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [{
        deviceId: '1002376a7f',
        name: 'Master top',
        uiid: 140,
        ip: '127.0.0.1',
        lanKey: '75d96eb4-c02f-4c93-bc1c-b8cad98ee71d',
        channels: 3,
        names: { '1': 'Master top SW1', '2': 'Master top SW2', '3': 'Master top SW3' },
        outlets: ['on', 'off', 'off'],
        online: true,
        lanOnline: true,
        cloudOnline: true,
      }],
    }))

    const chars = new Map()
    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate: (s) => `ab-${s}` },
        Categories: { SWITCH: 8, SENSOR: 10 },
        Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
        HapStatusError,
        HAPStatus,
      },
      platformAccessory: class {
        constructor(name, id) { this.displayName = name; this.UUID = id; this.context = {} }
        getService(type) {
          if (type === 'Info') return { setCharacteristic() { return this } }
          let c = chars.get(this.UUID)
          if (!c) {
            c = {
              value: false,
              statusCode: 0,
              setHandler: null,
              onGet() {},
              onSet(fn) { this.setHandler = fn },
              updateValue(v) {
                if (v instanceof Error) this.statusCode = v.hapStatus || -70402
                else { this.value = v; this.statusCode = 0 }
              },
            }
            chars.set(this.UUID, c)
          }
          return { getCharacteristic: () => c }
        }
      },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }
    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const p = new Platform(log, { licenseKey: TEST_KEY, autoDiscoverIps: false, lanTimeoutMs: 500 }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      backfillLogPath: null,
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      monitor: false,
    })
    await launch()
    p.license = makeLifetimeGrant()

    // Wire postJson to our local hanging TCP server with AbortSignal support
    p.lan.postJson = (ip, path, body, timeoutMs, signal) => new Promise((resolve, reject) => {
      const payload = JSON.stringify(body)
      const req = http.request({ host: ip, port, path, method: 'POST', timeout: timeoutMs }, (res) => {
        res.resume()
        res.on('end', () => resolve({ error: 0 }))
      })
      if (signal) {
        signal.addEventListener('abort', () => {
          req.destroy()
          reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }))
        }, { once: true })
      }
      req.on('error', reject)
      req.end(payload)
    })
    let refreshFetched = 0
    p.cloud = {
      up: true,
      updateDevice: async () => { throw new Error('cloud timeout') },
      fetchDevices: async () => {
        refreshFetched += 1
        return []
      },
    }

    const sw1Char = chars.get('ab-1002376a7fSW1')
    assert.equal(sw1Char.value, true)

    // Simulate HAP-NodeJS mutating characteristic.value = false before calling onSet(false), then command failing
    sw1Char.value = false
    await assert.rejects(() => sw1Char.setHandler(false), assertCommunicationFailure)

    await new Promise((r) => setTimeout(r, 120))
    assert.equal(serverSocketAborted, true, 'timed-out LAN HTTP socket must be destroyed immediately')
    assert.equal(p.pendingInternal.size, 0, 'failed command must clear internal echo suppression')
    assert.equal(sw1Char.value, true, 'HAP characteristic must reconcile back to confirmed ON state instead of falsely showing OFF')
    assert.equal(refreshFetched, 1, 'failed command must trigger live cloud state reconciliation')

    p.shutdown()
    server.close()
  })

  it('does not hammer healthy Cloud-online switches on TCP port 8081 during checkLanHealth, and refreshes real state on reconnect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-health-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [{
        deviceId: '1002376a7f',
        name: 'Master top',
        uiid: 140,
        ip: '192.168.0.161',
        lanKey: 'k',
        channels: 3,
        names: { '1': 'Master top SW1' },
        outlets: ['on', 'off', 'off'],
        online: true,
        lanOnline: true,
        cloudOnline: true,
      }],
    }))

    const chars = new Map()
    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate: (s) => `hl-${s}` },
        Categories: { SWITCH: 8, SENSOR: 10 },
        Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
        HapStatusError,
        HAPStatus,
      },
      platformAccessory: class {
        constructor(name, id) { this.displayName = name; this.UUID = id; this.context = {} }
        getService(type) {
          if (type === 'Info') return { setCharacteristic() { return this } }
          let c = chars.get(this.UUID)
          if (!c) {
            c = {
              value: false,
              statusCode: 0,
              onGet() {},
              onSet() {},
              updateValue(v) {
                if (v instanceof Error) this.statusCode = v.hapStatus || -70402
                else { this.value = v; this.statusCode = 0 }
              },
            }
            chars.set(this.UUID, c)
          }
          return { getCharacteristic: () => c }
        }
      },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }
    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const p = new Platform(log, { licenseKey: TEST_KEY, autoDiscoverIps: false }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      backfillLogPath: null,
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      monitor: false,
    })
    await launch()

    let tcpProbes = 0
    let mdnsQueries = 0
    p.lan.probeReachable = async () => {
      tcpProbes += 1
      return true
    }
    p.lan.queryDevice = () => {
      mdnsQueries += 1
    }
    p.cloud = {
      up: true,
      fetchDevices: async () => {
        // Device rebooted with startup="off" while offline -> Cloud now reports all channels off
        p.mergeCloud([{
          deviceid: '1002376a7f',
          name: 'Master top',
          online: true,
          extra: { uiid: 140 },
          params: { switches: [{ outlet: 0, switch: 'off' }, { outlet: 1, switch: 'off' }, { outlet: 2, switch: 'off' }] },
        }])
      },
    }

    // 1) Healthy Cloud-online switch -> checkLanHealth MUST NOT open TCP sockets to port 8081!
    await p.checkLanHealth()
    assert.equal(tcpProbes, 0)

    // 2) Device goes offline, reboots physically to OFF, and comes back online -> refreshes true OFF state!
    p.setDeviceOnline(p.deviceById('1002376a7f'), false, { detail: 'rebooting' })
    assert.equal(chars.get('hl-1002376a7fSW1').statusCode, -70402)

    await p.checkLanHealth()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(tcpProbes, 1)
    assert.equal(mdnsQueries >= 1, true)
    assert.equal(chars.get('hl-1002376a7fSW1').statusCode, 0)
    assert.equal(chars.get('hl-1002376a7fSW1').value, false, 'reconnected switch must refresh real OFF state instead of keeping stale ON')
    assert.equal(p.lan.devices.get('1002376a7f').outlets[0], 'off')
    p.shutdown()
  })

  it('immediately syncs HomeKit characteristic, registry, and LanControl if a slow Cloud command acks after HomeKit 2.5s budget', async () => {
    let resolveLateCloud
    const handle = await onSetHandle({
      lan: async () => { throw new Error('LAN timeout') },
      cloudUp: true,
      cloudUpdate: () => new Promise((resolve) => {
        resolveLateCloud = resolve
      }),
      license: makeLifetimeGrant(),
    })

    // Force withinBudget timeout (<2.5s) while Cloud WS request is still in-flight
    await assert.rejects(() => handle.run(true), assertCommunicationFailure)
    assert.equal(handle.characteristic.value, false)

    // 400ms after HomeKit rejected with -70402, CoolKit WS replies { error: 0 } (no params echo)
    resolveLateCloud({ error: 0 })
    await new Promise((r) => setTimeout(r, 80))

    assert.equal(handle.characteristic.value, true, 'HomeKit characteristic must immediately reflect late Cloud ON ack')
    assert.equal(handle.platform.devices[0].outlets[0], 'on')
    assert.equal(handle.platform.lan.devices.get('desk-1').outlets[0], 'on')
    handle.platform.shutdown()
  })
})

describe('Cloud deletion auto-prune & channel-precise Auto-Off timer (v1.0.6)', () => {
  it('automatically unregisters and removes devices deleted from eWeLink Cloud (including legacy eweDeviceId motion sensors) while guarding against empty cloud glitches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-prune-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [
        { deviceId: '10022e79fa', name: 'Trace living', uiid: 138, model: 'MINIR4', ip: '192.168.0.9', lanKey: 'k-trace', channels: 4, names: {}, outlets: ['off'] },
        { deviceId: 'a480111007', name: 'Motion Sensor bathroom', uiid: 7002, model: 'ZigbeeMotion', ip: null, lanKey: 'k-mot', channels: 1, names: {}, outlets: [] },
        { deviceId: '10011f2441', name: 'Bedroom desk', uiid: 1, model: 'BASICR2', ip: null, lanKey: 'k-desk', channels: 1, names: {}, outlets: ['on'] },
        { deviceId: '10017b00f8', name: 'ZBBridge-P', uiid: 168, model: 'ZBBridge-P', ip: '192.168.0.174', lanKey: null, channels: 1, names: {}, outlets: [] },
      ],
    }))

    const unregistered = []
    const generate = (seed) => `uuid-${seed}`
    const makeCachedAcc = (seed, displayName, context) => ({
      UUID: generate(seed),
      displayName,
      context,
      services: [],
      getService() {
        return {
          setCharacteristic() { return this },
          getCharacteristic() {
            return { value: false, statusCode: 0, onGet() {}, onSet() {}, updateValue(v) { if (!(v instanceof Error)) this.value = v } }
          },
        }
      },
    })

    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate },
        Categories: { SWITCH: 8, SENSOR: 10 },
        Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', MotionDetected: 'MotionDetected', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
        HapStatusError,
        HAPStatus,
      },
      registerPlatformAccessories() {},
      unregisterPlatformAccessories(_plugin, _platform, list) {
        unregistered.push(...list)
      },
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }
    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const p = new Platform(log, { licenseKey: TEST_KEY, autoDiscoverIps: false }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      backfillLogPath: null,
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      monitor: false,
    })

    // Simulate existing cachedAccessories including legacy eweDeviceId-only motion sensor
    p.configureAccessory(makeCachedAcc('10022e79faSWX', 'Trace living', { eweDeviceId: '10022e79fa', deviceId: '10022e79fa' }))
    p.configureAccessory(makeCachedAcc('a480111007SWX', 'Motion Sensor bathroom', { eweDeviceId: 'a480111007' }))
    p.configureAccessory(makeCachedAcc('10011f2441SWX', 'Bedroom desk', { eweDeviceId: '10011f2441', deviceId: '10011f2441' }))
    await launch()

    assert.equal(p.devices.length, 4)
    assert.equal(p.cached.size, 3)

    // 1) Empty cloud list (upstream outage) -> must NOT wipe active devices
    p.mergeCloud([], { authoritative: true })
    assert.equal(p.devices.length, 4)
    assert.equal(unregistered.length, 0)

    // 2) Authoritative cloud list with only Trace living remaining -> auto-prunes the 3 deleted devices!
    p.mergeCloud([
      { deviceid: '10022e79fa', name: 'Trace living', online: true, extra: { uiid: 138 }, params: { switches: [{ outlet: 0, switch: 'off' }] } },
    ], { authoritative: true })

    assert.deepEqual(p.devices.map((d) => d.deviceId), ['10022e79fa'])
    assert.equal(p.lan.devices.has('10011f2441'), false)
    assert.equal(p.lan.devices.has('10017b00f8'), false)
    assert.equal(p.cached.size, 1)
    assert.deepEqual(unregistered.map((a) => a.displayName).sort(), ['Bedroom desk', 'Motion Sensor bathroom'])
    assert.equal(p.history.list().some((ev) => ev.source === 'cloud_deleted' && ev.deviceId === '10011f2441'), true)
    p.shutdown()
  })

  it('auto-turns OFF Trace living and Trace bedroom after timer (whether turned ON from wall or HomeKit) without touching sibling High bedroom, and cancels on manual OFF', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-auto-off-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [
        {
          deviceId: '10022e79fa',
          name: 'Trace living',
          uiid: 138,
          model: 'MINIR4',
          ip: '192.168.0.9',
          lanKey: 'k-tl',
          channels: 4,
          names: {},
          outlets: ['off', 'off', 'off', 'off'],
        },
        {
          deviceId: '10023e66db',
          name: 'Bedroom',
          uiid: 126,
          model: 'DUALR3',
          ip: '192.168.0.171',
          lanKey: 'k-bed',
          channels: 2,
          names: { '1': 'Trace bedroom', '2': 'High bedroom' },
          outlets: ['off', 'off'],
        },
      ],
    }))

    const chars = new Map()
    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate: (s) => `ao2-${s}` },
        Categories: { SWITCH: 8, SENSOR: 10 },
        Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
        HapStatusError,
        HAPStatus,
      },
      platformAccessory: class {
        constructor(name, id) { this.displayName = name; this.UUID = id; this.context = {} }
        getService(type) {
          if (type === 'Info') return { setCharacteristic() { return this } }
          let c = chars.get(this.UUID)
          if (!c) {
            c = {
              value: false,
              statusCode: 0,
              onGet() {},
              onSet() {},
              updateValue(v) { if (!(v instanceof Error)) this.value = v },
            }
            chars.set(this.UUID, c)
          }
          return { getCharacteristic: () => c }
        }
      },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }
    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const p = new Platform(log, {
      licenseKey: TEST_KEY,
      autoDiscoverIps: false,
      autoOffDevices: ['Trace living', 'Trace bedroom'],
      autoOffMinutes: 0.002, // 120ms for fast deterministic test; default in schema/code is 60m (1 hour)
    }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      backfillLogPath: null,
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      monitor: false,
      autoOffMinWaitMs: 60,
    })
    await launch()
    p.license = makeLifetimeGrant()

    // Verify default fallback is 60 minutes when autoOffMinutes is not overridden
    const savedAutoOffMins = p.config.autoOffMinutes
    delete p.config.autoOffMinutes
    assert.equal(p.autoOffMinutesFor(p.deviceById('10022e79fa'), 0), 60)
    assert.equal(p.autoOffMinutesFor(p.deviceById('10023e66db'), 0), 60)
    assert.equal(p.autoOffMinutesFor(p.deviceById('10023e66db'), 1), 0, 'High bedroom (outlet 1) must NOT match Trace bedroom auto-off')
    p.config.autoOffMinutes = savedAutoOffMins

    const lanCommands = []
    p.lan.sendSwitch = async (id, outlet, on, cap) => {
      assert.equal(verifyCapability(cap, id), true)
      lanCommands.push([id, outlet, on])
      return true
    }

    // 1) Physical wall switch turns ON Trace living + BOTH channels of Bedroom (Trace bedroom & High bedroom)
    p.apply('10022e79fa', { switches: [{ outlet: 0, switch: 'on' }] }, { transport: 'lan', senderIp: '192.168.0.9' })
    p.apply('10023e66db', { switches: [{ outlet: 0, switch: 'on' }, { outlet: 1, switch: 'on' }] }, { transport: 'lan', senderIp: '192.168.0.171' })

    assert.equal(p.autoOffTimers.has('10022e79fa:0'), true)
    assert.equal(p.autoOffTimers.has('10023e66db:0'), true)
    assert.equal(p.autoOffTimers.has('10023e66db:1'), false, 'High bedroom must never get an auto-off timer')

    await new Promise((r) => setTimeout(r, 240))

    // Both Trace living and Trace bedroom turned OFF automatically, while High bedroom stayed ON!
    assert.equal(lanCommands.some(([id, outlet, on]) => id === '10022e79fa' && outlet === 0 && on === false), true)
    assert.equal(lanCommands.some(([id, outlet, on]) => id === '10023e66db' && outlet === 0 && on === false), true)
    assert.equal(lanCommands.some(([id, outlet]) => id === '10023e66db' && outlet === 1), false, 'High bedroom must stay ON untouched')
    assert.equal(p.deviceById('10022e79fa').outlets[0], 'off')
    assert.equal(p.deviceById('10023e66db').outlets[0], 'off')
    assert.equal(p.deviceById('10023e66db').outlets[1], 'on')
    assert.equal(p.history.list().some((ev) => ev.source === 'auto_off' && ev.channelName === 'Trace bedroom'), true)

    // 2) Turn Trace living ON, then manually turn OFF before timer fires -> timer & deadline cleanly cancelled!
    lanCommands.length = 0
    p.apply('10022e79fa', { switches: [{ outlet: 0, switch: 'on' }] }, { transport: 'lan', senderIp: '192.168.0.9' })
    assert.equal(p.autoOffTimers.has('10022e79fa:0'), true)
    p.apply('10022e79fa', { switches: [{ outlet: 0, switch: 'off' }] }, { transport: 'lan', senderIp: '192.168.0.9' })
    assert.equal(p.autoOffTimers.has('10022e79fa:0'), false)
    assert.equal(p.deviceById('10022e79fa').autoOffDeadlines, undefined)

    p.shutdown()
  })
})

describe('Cloud auto-reconnect toggle & Pairing Mode pause/resume', () => {
  it('does not schedule reconnect when autoReconnect is false, and pause()/resume() control Cloud cleanly', async () => {
    let loginCalls = 0
    let socketClosed = 0
    const stateEvents = []
    class FakeWS {
      constructor() {
        this.readyState = 1
        this.listeners = new Map()
        queueMicrotask(() => this.emit('open'))
      }
      addEventListener(ev, fn) {
        if (!this.listeners.has(ev)) this.listeners.set(ev, [])
        this.listeners.get(ev).push(fn)
      }
      emit(ev, data) {
        for (const fn of this.listeners.get(ev) || []) fn(data)
      }
      send(raw) {
        if (raw === 'ping') return
        const msg = JSON.parse(raw)
        if (msg.action === 'userOnline') {
          queueMicrotask(() => this.emit('message', { data: JSON.stringify({ error: 0, sequence: msg.sequence, config: { hbInterval: 60 } }) }))
        }
      }
      close() {
        socketClosed += 1
        this.readyState = 3
        this.emit('close')
      }
    }

    const fakeFetch = async (url) => {
      if (url.includes('/v2/user/login')) {
        loginCalls += 1
        return { json: async () => ({ error: 0, data: { at: 'tok1', user: { apikey: 'ak1' } } }) }
      }
      if (url.includes('/v2/family')) {
        return { json: async () => ({ error: 0, data: { familyList: [{ id: 'f1' }] } }) }
      }
      if (url.includes('/v2/device/thing')) {
        return { json: async () => ({ error: 0, data: { thingList: [] } }) }
      }
      if (url.includes('/dispatch/app')) {
        return { json: async () => ({ domain: 'eu-pconnect3.coolkit.cc' }) }
      }
      throw new Error(`unexpected url ${url}`)
    }

    const cloud = new CloudLink({
      username: 'user@example.com',
      password: 'secret',
      autoReconnect: false,
      fetch: fakeFetch,
      WebSocket: FakeWS,
      onStateChange: (s) => stateEvents.push(s),
    })

    const ok = await cloud.start()
    assert.equal(ok, true)
    assert.equal(cloud.up, true)
    assert.equal(loginCalls, 1)

    // Simulate eWeLink mobile app kicking the plugin's WebSocket
    cloud.socket.close()
    assert.equal(cloud.up, false)
    assert.equal(cloud.attempt, 0, 'must NOT schedule reconnect attempts when autoReconnect is false')
    assert.equal(cloud.timer, undefined)

    // Re-enable autoReconnect, reconnect via resume(), then pause()
    cloud.setAutoReconnect(true)
    const resumed = await cloud.resume({ reconnect: true })
    assert.equal(resumed, true)
    assert.equal(cloud.up, true)
    assert.equal(loginCalls, 2)

    await cloud.pause('pairing new switch')
    assert.equal(cloud.paused, true)
    assert.equal(cloud.up, false)
    assert.ok(socketClosed >= 2)

    // Direct connect() while paused must be a no-op (never kicks the eWeLink app)
    const blocked = await cloud.connect()
    assert.equal(blocked, false)
    assert.equal(loginCalls, 2)

    // Resume reconnects and syncs
    const backUp = await cloud.resume({ reconnect: true })
    assert.equal(backUp, true)
    assert.equal(cloud.paused, false)
    assert.equal(cloud.up, true)
    assert.equal(loginCalls, 3)
    assert.ok(stateEvents.length >= 4)

    await cloud.stop()
  })

  it('Platform respects cloudAutoReconnect config and live cloud-control.json pause/resume without restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-cloud-ctl-'))
    const registryPath = join(dir, 'registry.json')
    const controlPath = join(dir, 'ewelink-reach', 'cloud-control.json')
    writeFileSync(registryPath, JSON.stringify({ devices: [] }))

    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate: (s) => `cc-${s}` },
        Categories: { SWITCH: 8, SENSOR: 10 },
        Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', FirmwareRevision: 'FW' },
        HapStatusError,
        HAPStatus,
      },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }
    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const p = new Platform(log, {
      licenseKey: TEST_KEY,
      cloudAutoReconnect: false,
      autoDiscoverIps: false,
    }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      cloudControlPath: controlPath,
      backfillLogPath: null,
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      monitor: false,
    })
    await launch()

    let pauseCalls = 0
    let resumeCalls = 0
    p.cloud = {
      up: true,
      paused: false,
      autoReconnect: p.effectiveCloudAutoReconnect(readCloudControl(controlPath)),
      setAutoReconnect(v) { this.autoReconnect = v !== false },
      pause() { pauseCalls += 1; this.paused = true; this.up = false; return Promise.resolve() },
      resume() { resumeCalls += 1; this.paused = false; this.up = true; return Promise.resolve(true) },
      stop() {},
      getStatus() { return { up: this.up, paused: this.paused, autoReconnect: this.autoReconnect, hasCredentials: true, lastReason: null } },
    }
    assert.equal(p.cloud.autoReconnect, false, 'should honor cloudAutoReconnect: false from config')

    // 1) UI writes pause to cloud-control.json -> pollCloudControl pauses live without restart
    writeCloudControl(controlPath, { paused: true, pausedAt: Date.now(), reason: 'pairing', updatedAt: Date.now() })
    p.lastCloudControlMtime = 0
    p.pollCloudControl()
    assert.equal(pauseCalls, 1)
    assert.equal(p.cloud.paused, true)
    assert.equal(p.history.list().some((ev) => ev.source === 'cloud_control' && ev.state === 'paused'), true)

    // 2) UI writes resume + autoReconnect: true -> pollCloudControl resumes live
    writeCloudControl(controlPath, { paused: false, autoReconnect: true, resumeRequestedAt: Date.now(), updatedAt: Date.now() })
    p.lastCloudControlMtime = 0
    p.pollCloudControl()
    assert.equal(resumeCalls, 1)
    assert.equal(p.cloud.paused, false)
    assert.equal(p.cloud.autoReconnect, true)
    assert.equal(p.history.list().some((ev) => ev.source === 'cloud_control' && ev.state === 'resumed'), true)

    p.shutdown()
  })

  it('registers newly added eWeLink Light devices (tags.deviceIconType === 3) as Lightbulb while keeping Switches as Switch and hubs excluded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-light-icon-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({ devices: [] }))

    const registered = []
    let launch
    const api = {
      user: { storagePath: () => dir },
      hap: {
        uuid: { generate: (s) => `li-${s}` },
        Categories: { SWITCH: 8, LIGHTBULB: 5, SENSOR: 10 },
        Service: { Switch: 'Switch', Lightbulb: 'Lightbulb', MotionSensor: 'Motion', AccessoryInformation: 'Info' },
        Characteristic: { On: 'On', Manufacturer: 'Mfr', Model: 'Model', SerialNumber: 'SN', FirmwareRevision: 'FW' },
        HapStatusError,
        HAPStatus,
      },
      platformAccessory: class {
        constructor(name, id, cat) {
          this.displayName = name
          this.UUID = id
          this.category = cat
          this.context = {}
          this.services = new Map()
        }
        getService(type) {
          if (type === 'Info') return { setCharacteristic() { return this } }
          return this.services.get(type) || null
        }
        addService(type) {
          const svc = {
            type,
            getCharacteristic: () => ({ value: false, onGet() {}, onSet() {}, updateValue() {} }),
          }
          this.services.set(type, svc)
          return svc
        }
      },
      registerPlatformAccessories(_p, _pl, list) { registered.push(...list) },
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }
    const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
    const p = new Platform(log, { licenseKey: TEST_KEY, autoDiscoverIps: false }, api, {
      registryPath,
      licensePath: join(dir, 'lic.json'),
      historyPath: join(dir, 'history.json'),
      backfillLogPath: null,
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      monitor: false,
    })
    await launch()

    p.mergeCloud([
      { deviceid: '10011f2441', name: 'desk', online: true, tags: { deviceIconType: 3 }, extra: { uiid: 1 }, params: { switch: 'off' } },
      { deviceid: '1002318be8', name: 'نافورة', online: true, tags: { deviceIconType: 1 }, extra: { uiid: 1 }, params: { switch: 'off' } },
      { deviceid: 'zb1', name: 'ZBBridge-P', online: true, extra: { uiid: 66 }, params: {} },
    ], { authoritative: true })

    assert.equal(registered.length, 2, 'hub must be excluded while desk and fountain register')
    const deskAcc = registered.find((a) => a.displayName === 'desk')
    const fountainAcc = registered.find((a) => a.displayName === 'نافورة')
    assert.equal(deskAcc.category, 5, 'desk (deviceIconType=3) must register as LIGHTBULB')
    assert.ok(deskAcc.getService('Lightbulb'), 'desk must have Lightbulb service')
    assert.equal(fountainAcc.category, 8, 'fountain (deviceIconType=1) must register as SWITCH')
    assert.ok(fountainAcc.getService('Switch'), 'fountain must have Switch service')

    p.shutdown()
  })
})

// A Frigate `events` update for a tracked object that has really moved (position_changes >= 1):
// the only message that turns Frigate motion lights on.
function moving(camera, label = 'person') {
  return {
    topic: 'events',
    payload: JSON.stringify({
      type: 'update',
      before: { camera, label },
      after: { camera, label, active: true, stationary: false, false_positive: false, position_changes: 1 },
    }),
  }
}

describe('Frigate real-time motion lighting & Apple TV presence guard', () => {
  it('triggers instantly on motion, extends sliding timer on repeat motion, holds ON while TV is ON, and turns OFF when idle & TV OFF', async () => {
    const triggers = []
    const expires = []
    let tvIsOn = true

    const ctl = new FrigateMotionController({
      rules: [
        { camera: 'tenda_cam2', devices: ['kitchen'], timeoutMinutes: 0.002 }, // 120ms
        { camera: 'tenda_cam4', devices: ['Reception left', 'Reception right'], timeoutMinutes: 0.002, tvGuard: { host: '192.168.0.132' } },
      ],
      checkTv: async () => tvIsOn,
      onTrigger: async (rule, meta) => { triggers.push([meta.camera, rule.devices]) },
      onExpire: async (rule, meta) => { expires.push([meta.camera, rule.devices]) },
    })

    // 1) Kitchen motion triggers immediately and re-extends on second motion
    ctl.handleWsMessage(moving('tenda_cam2'))
    assert.equal(triggers.length, 1)
    assert.deepEqual(triggers[0], ['tenda_cam2', ['kitchen']])

    // 2) Reception motion triggers immediately; TV is ON so it must NOT turn off at 120ms!
    ctl.handleWsMessage(moving('tenda_cam4'))
    assert.equal(triggers.length, 2)

    await new Promise((r) => setTimeout(r, 170))
    assert.equal(expires.some(([cam]) => cam === 'tenda_cam2'), true, 'kitchen should auto-off after idle timeout')
    assert.equal(expires.some(([cam]) => cam === 'tenda_cam4'), false, 'reception must stay ON while TV is ON')

    // 3) TV turns OFF -> reception turns OFF after the next idle window
    tvIsOn = false
    await new Promise((r) => setTimeout(r, 170))
    assert.equal(expires.some(([cam]) => cam === 'tenda_cam4'), true, 'reception must auto-off once TV is OFF and idle')

    ctl.stop()
  })
})

describe('Frigate lighting reacts to detected objects, not raw pixel motion', () => {
  function make(rule = {}) {
    const triggers = []
    const ctl = new FrigateMotionController({
      rules: [{ camera: 'cam', devices: ['kitchen'], timeoutMinutes: 60, ...rule }],
      frigateUrl: 'http://127.0.0.1:1',
      onTrigger: async (_rule, meta) => { triggers.push(meta.camera) },
    })
    return { ctl, triggers, entry: ctl.state.get('cam') }
  }

  it('ignores <cam>/motion entirely: no trigger, no deadline, no motionActive', () => {
    const { ctl, triggers, entry } = make()
    ctl.handleWsMessage({ topic: 'cam/motion', payload: 'ON' })
    ctl.handleWsMessage({ topic: 'cam/motion', payload: '1' })
    assert.equal(triggers.length, 0)
    assert.equal(entry.deadlineMs, 0)
    assert.equal(entry.timer, null)
    assert.equal(entry.motionActive, false)
    ctl.stop()
  })

  it('<cam>/person/active count > 0 sets motionActive without turning on; 0 clears it', () => {
    const { ctl, triggers, entry } = make()
    ctl.handleWsMessage({ topic: 'cam/person/active', payload: '1' })
    assert.equal(triggers.length, 0, 'the count only holds presence, it never turns lights on')
    assert.equal(entry.motionActive, true)
    assert.equal(entry.deadlineMs, 0)
    ctl.handleWsMessage({ topic: 'cam/person/active', payload: '0' })
    assert.equal(entry.motionActive, false)
    assert.equal(triggers.length, 0)
    ctl.handleWsMessage({ topic: 'cam/person/active', payload: 'garbage' })
    assert.equal(entry.motionActive, false)
    ctl.stop()
  })

  it('ignores stationary total <cam>/person, /snapshot, other labels and unwatched cameras or zones', () => {
    const { ctl, triggers, entry } = make()
    ctl.handleWsMessage({ topic: 'cam/person', payload: '1' })
    ctl.handleWsMessage({ topic: 'cam/person/snapshot', payload: '1' })
    ctl.handleWsMessage({ topic: 'cam/car/active', payload: '1' })
    ctl.handleWsMessage({ topic: 'kitchen_zone/person/active', payload: '1' })
    assert.equal(triggers.length, 0)
    assert.equal(entry.motionActive, false)
    assert.equal(entry.deadlineMs, 0)
    ctl.stop()
  })

  it('events: only active (non-stationary, non-false-positive, non-end) matching objects that moved (position_changes >= 1) on a watched camera trigger', () => {
    let nowMs = 1_000_000
    const triggers = []
    const ctl = new FrigateMotionController({
      rules: [{ camera: 'cam', devices: ['kitchen'], timeoutMinutes: 60 }],
      frigateUrl: 'http://127.0.0.1:1',
      now: () => nowMs,
      onTrigger: async (_rule, meta) => { triggers.push(meta.camera) },
    })
    const entry = ctl.state.get('cam')
    const ev = (type, label, extraAfter = {}, camera = 'cam') => ({
      topic: 'events',
      payload: JSON.stringify({ type, before: { camera, label }, after: { camera, label, ...extraAfter } }),
    })
    ctl.handleWsMessage(ev('new', 'car', { active: true, stationary: false, position_changes: 1 }))
    ctl.handleWsMessage(ev('end', 'person', { active: true, stationary: false, position_changes: 1 }))
    ctl.handleWsMessage(ev('new', 'person', { active: true, stationary: false, position_changes: 1 }, 'other_cam'))
    ctl.handleWsMessage(ev('update', 'person', { active: false, stationary: true, position_changes: 1 }))
    ctl.handleWsMessage(ev('update', 'person', { stationary: true, position_changes: 1 }))
    ctl.handleWsMessage(ev('update', 'person', { active: false, position_changes: 1 }))
    ctl.handleWsMessage(ev('new', 'person', { active: true, stationary: false, false_positive: true, position_changes: 1 }))
    ctl.handleWsMessage(ev('new', 'person', { active: true, stationary: false, position_changes: 0 }))
    assert.equal(triggers.length, 0)
    assert.equal(entry.deadlineMs, 0)

    // Active person triggers and arms deadline
    ctl.handleWsMessage(ev('update', 'person', { active: true, stationary: false, position_changes: 1 }))
    assert.equal(triggers.length, 1)
    const armedDeadline = entry.deadlineMs
    assert.equal(armedDeadline, nowMs + 3_600_000)

    // 60s stationary heartbeat updates (e.g. a chair stuck as person) MUST NOT extend the deadline
    nowMs += 60_000
    ctl.handleWsMessage(ev('update', 'person', { active: false, stationary: true, motionless_count: 300, position_changes: 1 }))
    assert.equal(entry.deadlineMs, armedDeadline, 'stationary update must not extend auto-off deadline')

    // Waking back up to active DOES extend the deadline
    nowMs += 60_000
    ctl.handleWsMessage(ev('update', 'person', { active: true, stationary: false, motionless_count: 0, position_changes: 2 }))
    assert.equal(entry.deadlineMs, nowMs + 3_600_000, 'active update extends auto-off deadline')
    ctl.stop()
  })

  it('reviews never turn lights on (no movement info; same tracked objects as events)', () => {
    const { ctl, triggers } = make()
    const rv = (type, objects, extraAfter = {}) => ({
      topic: 'reviews',
      payload: { type, before: { camera: 'cam' }, after: { camera: 'cam', data: { objects }, ...extraAfter } },
    })
    ctl.handleWsMessage(rv('new', ['car']))
    ctl.handleWsMessage(rv('end', ['person']))
    ctl.handleWsMessage(rv('update', ['person'], { end_time: 1700000000 }))
    ctl.handleWsMessage(rv('new', []))
    assert.equal(triggers.length, 0)
    ctl.handleWsMessage(rv('new', ['car', 'person'], { end_time: null }))
    ctl.handleWsMessage(rv('update', ['person'], { end_time: null }))
    assert.equal(triggers.length, 0, 'a review alone must not turn lights on')
    ctl.stop()
  })

  it('custom rule.objects (case-insensitive) triggers on a moving cat and not on person', () => {
    const { ctl, triggers, entry } = make({ objects: ['Cat'] })
    assert.deepEqual(ctl.rules[0].objects, ['cat'])
    ctl.handleWsMessage(moving('cam', 'person'))
    ctl.handleWsMessage({ topic: 'cam/person/active', payload: '1' })
    assert.equal(triggers.length, 0)
    assert.equal(entry.motionActive, false, 'person count is ignored for a cat rule')
    ctl.handleWsMessage(moving('cam', 'cat'))
    assert.equal(triggers.length, 1)
    ctl.handleWsMessage({ topic: 'cam/cat/active', payload: '2' })
    assert.equal(entry.motionActive, true)
    ctl.stop()
  })

  it('two labels: motionActive stays true until every label active count is 0', () => {
    const { ctl, triggers, entry } = make({ objects: ['person', 'cat'] })
    ctl.handleWsMessage(moving('cam', 'person'))
    ctl.handleWsMessage(moving('cam', 'cat'))
    assert.equal(triggers.length, 1, 'the second trigger is debounced by the turn-on cooldown')
    ctl.handleWsMessage({ topic: 'cam/person/active', payload: '1' })
    ctl.handleWsMessage({ topic: 'cam/cat/active', payload: '1' })
    ctl.handleWsMessage({ topic: 'cam/cat/active', payload: '0' })
    assert.equal(entry.motionActive, true, 'person is still actively present')
    ctl.handleWsMessage({ topic: 'cam/person/active', payload: '0' })
    assert.equal(entry.motionActive, false)
    assert.equal(triggers.length, 1, 'a 0 count never triggers')
    ctl.stop()
  })

  it('a new track that has not moved yet (position_changes 0) never turns lights on; the first real move does', () => {
    const { ctl, triggers, entry } = make()
    const ev = (type, extraAfter) => ({
      topic: 'events',
      payload: JSON.stringify({
        type,
        before: { camera: 'cam', label: 'person', id: 'chair-1' },
        after: { camera: 'cam', label: 'person', id: 'chair-1', ...extraAfter },
      }),
    })
    // (a) Re-created track of a static chair: Frigate still calls it active for ~10 s.
    ctl.handleWsMessage(ev('new', { active: true, stationary: false, false_positive: false, motionless_count: 0, position_changes: 0 }))
    ctl.handleWsMessage(ev('update', { active: true, stationary: false, false_positive: false, motionless_count: 12, position_changes: 0 }))
    ctl.handleWsMessage(ev('update', { active: true, stationary: false, false_positive: false }))
    assert.equal(triggers.length, 0, 'an object that never moved must not turn lights on')
    assert.equal(entry.deadlineMs, 0)
    // (b) The same object really moves (Frigate bumps position_changes 0 -> 1).
    ctl.handleWsMessage(ev('update', { active: true, stationary: false, false_positive: false, position_changes: 1 }))
    assert.equal(triggers.length, 1, 'a tracked object that actually moved turns lights on')
    assert.ok(entry.deadlineMs > 0)
    ctl.stop()
  })

  it('count topic tenda_cam4/person/active only holds presence: motionActive true, no turn-on', () => {
    const triggers = []
    const ctl = new FrigateMotionController({
      rules: [{ camera: 'tenda_cam4', devices: ['Reception left', 'Reception right'], timeoutMinutes: 60 }],
      frigateUrl: 'http://127.0.0.1:1',
      onTrigger: async (_rule, meta) => { triggers.push(meta.camera) },
    })
    const entry = ctl.state.get('tenda_cam4')
    ctl.handleWsMessage({ topic: 'tenda_cam4/person/active', payload: '1' })
    assert.equal(triggers.length, 0, 'the active count alone must not turn lights on')
    assert.equal(entry.deadlineMs, 0)
    assert.equal(entry.motionActive, true)
    ctl.stop()
  })

  it('recorded reception chair event (stationary, inactive, position_changes 0) never turns lights on', () => {
    const triggers = []
    const ctl = new FrigateMotionController({
      rules: [{ camera: 'tenda_cam4', devices: ['Reception left', 'Reception right'], timeoutMinutes: 60 }],
      frigateUrl: 'http://127.0.0.1:1',
      onTrigger: async (_rule, meta) => { triggers.push(meta.camera) },
    })
    const after = { camera: 'tenda_cam4', label: 'person', score: 0.86, stationary: true, active: false, motionless_count: 2957, position_changes: 0, false_positive: false }
    for (const type of ['new', 'update']) {
      ctl.handleWsMessage({ topic: 'events', payload: JSON.stringify({ type, before: after, after }) })
    }
    assert.equal(triggers.length, 0)
    assert.equal(ctl.state.get('tenda_cam4').deadlineMs, 0)
    ctl.stop()
  })

  it('missing or empty objects default to person', () => {
    assert.deepEqual(make().ctl.rules[0].objects, ['person'])
    assert.deepEqual(make({ objects: [] }).ctl.rules[0].objects, ['person'])
    assert.deepEqual(make({ objects: ['', null] }).ctl.rules[0].objects, ['person'])
  })
})
