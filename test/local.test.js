import http from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const { HapStatusError, HAPStatus } = createRequire('/usr/local/lib/node_modules/homebridge/package.json')('@homebridge/hap-nodejs')
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { CloudLink } from '../lib/cloud.js'
import { openSeal, seal } from '../lib/crypto.js'
import { LanControl, switchesPayload } from '../lib/lan.js'
import {
  applyPaymobEvent,
  controlAllowed,
  grantLifetime,
  grantMonth,
} from '../lib/license.js'
import plugin from '../lib/index.js'
import Platform, { loadDevices } from '../lib/platform.js'

describe('platform registration', () => {
  it('registers the live platform name eWeLink', () => {
    const calls = []
    plugin({
      registerPlatform(...args) {
        calls.push(args)
      },
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], 'homebridge-ewelink-local')
    assert.equal(calls[0][1], 'eWeLink')
    assert.equal(calls[0][2], Platform)
  })
})

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function mentionsBothModes(text) {
  const lower = text.toLowerCase()
  const localWithoutInternet = lower.includes('no internet') && (lower.includes('local network') || lower.includes('local control'))
  const internetWhenUp = lower.includes('when the internet is up') || lower.includes('when it is up')
  return localWithoutInternet && internetWhenUp && lower.includes('internet')
}

describe('listing copy', () => {
  it('names both modes and keeps the live platform identity', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const schema = JSON.parse(readFileSync(join(root, 'config.schema.json'), 'utf8'))
    const readme = readFileSync(join(root, 'README.md'), 'utf8')
    for (const text of [pkg.displayName, schema.headerDisplay, pkg.description]) {
      assert.equal(mentionsBothModes(text), true, text)
      assert.equal(text.includes('eWeLink Local'), false)
      assert.equal(text.includes('Local-first'), false)
    }
    assert.equal(readme.startsWith(`# ${pkg.displayName}\n`), true)
    const firstImage = readme.split('\n').find((line) => line.startsWith('!['))
    assert.equal(firstImage, '![eWeLink Reach](assets/logo.jpg)')
    assert.equal(pkg.name, 'homebridge-ewelink-local')
    assert.equal(schema.pluginAlias, 'eWeLink')
    for (const token of ['homebridge-plugin', 'supports-hap', 'eWeLink', 'Sonoff', 'LAN', 'local', 'cloud', 'internet']) {
      assert.equal(pkg.keywords.includes(token), true, token)
    }
    assert.equal(pkg.keywords.includes('supports-matter'), false)
  })
})

describe('seal', () => {
  it('round-trips a switch body', () => {
    const sealed = seal('device-key', { switch: 'on' })
    assert.deepEqual(openSeal('device-key', sealed.data, sealed.iv), { switch: 'on' })
  })
})

describe('switches payload', () => {
  it('sends every known channel when the rest of the state is cached', () => {
    const payload = switchesPayload(
      { channels: 3, outlets: ['on', 'off', 'on'] },
      new Map([[1, 'on']]),
    )
    assert.deepEqual(payload, [
      { switch: 'on', outlet: 0 },
      { switch: 'on', outlet: 1 },
      { switch: 'on', outlet: 2 },
    ])
  })

  it('includes a channel the device advertised beyond the saved count', () => {
    const payload = switchesPayload(
      { channels: 3, outlets: ['off', 'off', 'on', 'off'] },
      new Map([[0, 'on']]),
    )
    assert.equal(payload.length, 4)
    assert.equal(payload[3].switch, 'off')
  })

  it('sends only the changed channel when the others are unknown', () => {
    const payload = switchesPayload({ channels: 3, outlets: [] }, new Map([[0, 'off']]))
    assert.deepEqual(payload, [{ switch: 'off', outlet: 0 }])
  })
})

describe('registry', () => {
  it('boots from the local file when the cloud is not asked', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ewelink-local-'))
    const path = join(dir, 'registry.json')
    const devices = loadDevices({
      registryPath: path,
    }, {
      loadRegistry: () => [],
      importFromAccessoryCache: () => [{
        deviceId: 'abc',
        name: 'Kitchen',
        uiid: 138,
        lanKey: 'k',
        ip: '192.168.0.5',
        channels: 1,
        names: {},
        outlets: [],
      }],
      saveRegistry: (_path, saved) => {
        assert.equal(saved[0].name, 'Kitchen')
      },
    })
    assert.equal(devices[0].deviceId, 'abc')
    assert.equal(devices.length, 1)
  })
})

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

describe('LAN control', () => {
  it('decrypts a command and does not wait on a different device', async () => {
    let kitchenBody
    const control = new LanControl({
      timeoutMs: 200,
      postJson: (ip, path, body) => {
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

  it('applies a TXT advertisement without a cloud round-trip', () => {
    const seen = []
    const control = new LanControl({ onUpdate: (id, params) => seen.push([id, params]) })
    control.remember({ deviceId: 'abc', name: 'Door', uiid: 1, ip: null, lanKey: 'device-key', channels: 1, outlets: [] })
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
    assert.equal(opened.switches[2].switch, 'on')
    server.close()
  })
})

function commandHarness(license, now = new Date()) {
  const sends = []
  const platform = new Platform(() => {}, null, null)
  platform.api = { hap: { HapStatusError, HAPStatus } }
  platform.license = license
  platform.now = () => now
  platform.config = { licensePath: '/missing-thabit-license.json' }
  platform.lan = {
    sendSwitch: async () => {
      sends.push('lan')
      return true
    },
    sendAll: async () => {
      sends.push('all')
      return true
    },
  }
  platform.cloud = {
    up: true,
    updateDevice: async () => {
      sends.push('cloud')
    },
  }
  platform.log = Object.assign(() => {}, { info() {}, warn() {}, error() {} })
  return { platform, sends }
}

const door = { deviceId: 'door-1', name: 'Door', uiid: 1, channels: 1 }

async function onSetHandle({ lan, cloudUp, cloudUpdate, license }) {
  const sends = []
  const handlers = []
  const generate = (seed) => `onset-${seed}`
  const deviceId = 'desk-1'
  const service = {
    setCharacteristic() { return service },
    getCharacteristic() {
      return {
        onSet(fn) { handlers.push(fn) },
        value: false,
        updateValue() {},
      }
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
  const api = {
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
  const dir = mkdtempSync(join(tmpdir(), 'thabit-onset-'))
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
    registryPath,
    licensePath: join(dir, 'missing-license.json'),
    monitor: false,
  }, api)
  platform.configureAccessory(cached)
  await launch()
  platform.license = license
  platform.lan.sendSwitch = async (...args) => {
    sends.push(['lan', ...args])
    return lan(...args)
  }
  platform.lan.sendAll = platform.lan.sendSwitch
  platform.cloud = {
    up: cloudUp,
    updateDevice: async (...args) => {
      sends.push(['cloud', ...args])
      return cloudUpdate(...args)
    },
  }
  return { run: (value) => handlers[0](value), sends }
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
        license: grantLifetime({}),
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
      license: grantLifetime({}),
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
      license: grantLifetime({}),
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
        license: grantLifetime({}),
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

  it('rejects an inactive subscription with a handled status and sends nothing', async () => {
    const handle = await onSetHandle({
      lan: async () => true,
      cloudUp: true,
      cloudUpdate: async () => true,
      license: null,
    })
    await assert.rejects(() => handle.run(true), assertCommunicationFailure)
    assert.deepEqual(handle.sends, [])
  })
})

describe('subscription gate', () => {
  it('does not send without a license, after expiry, or after a hand edit', async () => {
    const missing = commandHarness(null)
    await assert.rejects(() => missing.platform.command(door, 'single', true))
    assert.deepEqual(missing.sends, [])

    const expired = grantMonth({}, new Date('2020-01-01T00:00:00Z'))
    const expiredRun = commandHarness(expired, new Date('2026-06-01T00:00:00Z'))
    await assert.rejects(() => expiredRun.platform.command(door, 'single', true))
    assert.deepEqual(expiredRun.sends, [])

    const editedDate = grantMonth({}, new Date())
    editedDate.paidUntil = new Date(Date.now() + 86400000 * 400).toISOString()
    const editedDateRun = commandHarness(editedDate)
    await assert.rejects(() => editedDateRun.platform.command(door, 'single', true))
    assert.deepEqual(editedDateRun.sends, [])

    const editedLife = grantMonth({}, new Date('2020-01-01T00:00:00Z'))
    editedLife.lifetime = true
    const editedLifeRun = commandHarness(editedLife, new Date('2026-06-01T00:00:00Z'))
    await assert.rejects(() => editedLifeRun.platform.command(door, 'single', true))
    assert.deepEqual(editedLifeRun.sends, [])
    assert.equal(controlAllowed(editedLife, new Date()), false)
  })

  it('still sends until paidUntil after cancel or a failed renewal, then stops', async () => {
    const paid = grantMonth({}, new Date('2020-01-15T00:00:00Z'))
    const canceled = applyPaymobEvent(paid, { trigger_type: 'canceled' })
    const during = commandHarness(canceled, new Date('2020-02-01T00:00:00Z'))
    assert.equal(await during.platform.command(door, 'single', true), undefined)
    assert.deepEqual(during.sends, ['lan'])

    const after = commandHarness(canceled, new Date('2020-03-01T00:00:00Z'))
    await assert.rejects(() => after.platform.command(door, 'single', false))
    assert.deepEqual(after.sends, [])

    const current = grantMonth({}, new Date())
    const failed = applyPaymobEvent(current, { trigger_type: 'Failed Transaction' })
    const failedRun = commandHarness(failed)
    await failedRun.platform.command(door, 'single', true)
    assert.deepEqual(failedRun.sends, ['lan'])
  })

  it('fails only that switch when the local network and the internet are both down', async () => {
    const run = commandHarness(grantLifetime({}))
    run.platform.cloud.up = false
    run.platform.lan.sendSwitch = async () => {
      throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
    }
    await assert.rejects(
      () => run.platform.command(door, 'single', true),
      (error) => error instanceof HapStatusError && error.hapStatus === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    )
    assert.deepEqual(run.sends, [])
  })

  it('sends after a real lifetime grant and a real month grant', async () => {
    const life = commandHarness(grantLifetime({}))
    await life.platform.command(door, 'single', true)
    assert.deepEqual(life.sends, ['lan'])

    const month = commandHarness(grantMonth({}, new Date()))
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
    const api = {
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
    const dir = mkdtempSync(join(tmpdir(), 'thabit-identity-'))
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
    const platform = new Platform(log, {
      registryPath,
      licensePath: join(dir, 'missing-license.json'),
      monitor: false,
    }, api)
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
    const api = {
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
    const dir = mkdtempSync(join(tmpdir(), 'thabit-extra-'))
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      devices: [
        { deviceId, name: 'Door', uiid: 1, model: 'BASIC', ip: '10.0.0.8', lanKey: 'test-key', channels: 1, names: {}, outlets: [] },
        { deviceId: 'zb-bridge', name: 'ZBBridge-P', uiid: 66, model: 'ZBBridge', ip: null, lanKey: 'bridge-key', channels: 1, names: {}, outlets: [] },
      ],
    }))
    const platform = new Platform(log, {
      registryPath,
      licensePath: join(dir, 'missing-license.json'),
      monitor: false,
    }, api)
    platform.configureAccessory(cached)
    await launch()
    assert.deepEqual(registered, [])
    assert.equal(platform.cached.has(generate('zb-bridgeSWX')), false)
  })
})
