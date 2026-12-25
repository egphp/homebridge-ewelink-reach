import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { CloudLink } from '../lib/cloud.js'
import { readCloudControl, readCloudStatus, writeCloudControl } from '../lib/cloud-control.js'
import { LanControl } from '../lib/lan.js'
import {
  canonicalGrant,
  keyHashOf,
  persistBridgeId,
  purgeLicenseEnvelope,
  readLicenseEnvelope,
  readPersistedBridgeId,
  saveLicenseEnvelope,
  syncLicense,
} from '../lib/license.js'
import { FrigateMotionController, probeAirPlayStatusFlags } from '../lib/motion-automation.js'
import Platform from '../lib/platform.js'
import * as registryMod from '../lib/registry.js'
import { loadMotionDeadlines, loadRegistry, saveMotionDeadlines } from '../lib/registry.js'

const { HapStatusError, HAPStatus } = createRequire('/usr/local/lib/node_modules/homebridge/package.json')('@homebridge/hap-nodejs')

const { publicKey: testPubKey, privateKey: testPrivKey } = generateKeyPairSync('ed25519')
const TEST_PUB_PEM = testPubKey.export({ type: 'spki', format: 'pem' })
const TEST_KEY = 'REACH-PRO-1234-5678-ABCD-EF01'
const TEST_BRIDGE_ID = 'HB-A1B2C3D4E5F6010203040506'
const DAY = 86400 * 1000

function signGrant({ bridgeId = TEST_BRIDGE_ID, issuedAt = new Date(), offlineDays = 14 } = {}) {
  const grant = {
    v: 3,
    bridgeId,
    keyHash: keyHashOf(TEST_KEY),
    plan: 'monthly',
    lifetime: false,
    paidUntil: new Date(issuedAt.getTime() + 30 * DAY).toISOString(),
    offlineUntil: new Date(issuedAt.getTime() + offlineDays * DAY).toISOString(),
    cancelAtPeriodEnd: false,
    issuedAt: issuedAt.toISOString(),
  }
  const sig = cryptoSign(null, Buffer.from(canonicalGrant(grant), 'utf8'), testPrivKey).toString('base64url')
  return { ...grant, sig }
}

const quietLog = () => Object.assign(() => {}, { info() {}, warn() {}, error() {} })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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

function assertCommunicationFailure(error) {
  assert.equal(error instanceof HapStatusError, true)
  assert.equal(error.hapStatus, -70402)
  return true
}

// Full Platform + fake HAP characteristics. `chars` is keyed by accessory UUID.
async function makeHarness({ devices, config = {}, runtime = {}, prepare = null }) {
  const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-'))
  if (prepare) prepare(dir)
  const registryPath = join(dir, 'registry.json')
  writeFileSync(registryPath, JSON.stringify({ devices }))
  const chars = new Map()
  const generate = (seed) => `pf-${seed}`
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
            onGet(fn) { this.getHandler = fn },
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
    unregisterPlatformAccessories() {},
    on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
  }
  const p = new Platform(quietLog(), { licenseKey: TEST_KEY, autoDiscoverIps: false, ...config }, api, {
    registryPath,
    licensePath: join(dir, 'lic.json'),
    historyPath: join(dir, 'history.json'),
    backfillLogPath: null,
    publicKeyPem: TEST_PUB_PEM,
    bridgeId: TEST_BRIDGE_ID,
    monitor: false,
    ...runtime,
  })
  await launch()
  return { p, chars, dir, registryPath, generate }
}

const plainDevice = (extra = {}) => ({
  deviceId: 'dev-1',
  name: 'Desk',
  uiid: 1,
  model: 'BASIC',
  ip: null,
  lanKey: 'k',
  channels: 1,
  names: {},
  outlets: ['on'],
  ...extra,
})

// A Platform wired like test/local.test.js `commandHarness` (no HAP chars) with a valid grant.
function commandHarness({ cloudUp, lan, cloud }) {
  const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-cmd-'))
  const platform = new Platform(() => {}, null, null, {
    licensePath: join(dir, 'license.json'),
    registryPath: join(dir, 'registry.json'),
    publicKeyPem: TEST_PUB_PEM,
    bridgeId: TEST_BRIDGE_ID,
  })
  platform.api = { hap: { HapStatusError, HAPStatus } }
  platform.license = signGrant()
  platform.highWaterMs = 0
  platform.config = { licenseKey: TEST_KEY, autoDiscoverIps: false }
  platform.lan = { sendSwitch: lan, sendAll: lan, reprobeDevice() {}, hasAddress: () => false, remember() {} }
  platform.cloud = { up: cloudUp, updateDevice: cloud }
  platform.log = quietLog()
  return { platform, dir }
}

describe('Fix 1: offline handling', () => {
  it('marks No Response (-70402) without overwriting the last known value with a fake OFF, and recovers on reconnect', async () => {
    const { p, chars, generate } = await makeHarness({ devices: [plainDevice()] })
    const char = chars.get(generate('dev-1SWX'))
    char.value = true // lamp is physically ON
    const device = p.deviceById('dev-1')

    p.setDeviceOnline(device, false, { source: 'test' })
    assert.equal(char.statusCode, -70402)
    assert.equal(char.value, true, 'must not rewrite a lit lamp as OFF')
    assert.throws(() => char.getHandler(), assertCommunicationFailure)

    p.setDeviceOnline(device, true, { source: 'test' })
    assert.equal(char.statusCode, 0, 'restoreDeviceOnlineInHap must clear the error status')
    assert.equal(char.getHandler(), true)
    p.shutdown()
  })

  it('does not mark a device offline after ONE failed command (cloud down), only after two consecutive ones', async () => {
    const { platform } = commandHarness({
      cloudUp: false,
      lan: async () => { throw new Error('ECONNRESET') },
      cloud: async () => { throw new Error('unused') },
    })
    const device = { deviceId: 'd1', name: 'Door', uiid: 1, channels: 1, ip: '10.0.0.5', outlets: ['off'] }
    platform.lan.hasAddress = () => true
    await assert.rejects(() => platform.command(device, 'single', true), assertCommunicationFailure)
    assert.notEqual(device.online, false, 'one failure is not an outage')
    await assert.rejects(() => platform.command(device, 'single', true), assertCommunicationFailure)
    assert.equal(device.online, false, 'second consecutive failure marks it offline')
  })

  it('a LAN-only device (cloud offline) stays reachable after one failed command', async () => {
    const { platform } = commandHarness({
      cloudUp: false,
      lan: async () => { throw new Error('ECONNRESET') },
      cloud: async () => {},
    })
    platform.lan.hasAddress = () => true
    const device = { deviceId: 'd9', name: 'Left', uiid: 1, channels: 1, ip: '10.0.0.7', outlets: ['on'], cloudOnline: false, lanOnline: true }
    await assert.rejects(() => platform.command(device, 'single', true), assertCommunicationFailure)
    assert.equal(platform.isDeviceReachable(device), true, 'one miss must not flip lanOnline')
    assert.equal(device.lanOnline, true)
  })

  it('a success between failures resets the counter', async () => {
    let fail = true
    const { platform } = commandHarness({
      cloudUp: false,
      lan: async () => {
        if (fail) throw new Error('ECONNRESET')
        return true
      },
      cloud: async () => {},
    })
    platform.lan.hasAddress = () => true
    const device = { deviceId: 'd1', name: 'Door', uiid: 1, channels: 1, ip: '10.0.0.5', outlets: ['off'] }
    await assert.rejects(() => platform.command(device, 'single', true), assertCommunicationFailure)
    fail = false
    await platform.command(device, 'single', true)
    fail = true
    await assert.rejects(() => platform.command(device, 'single', true), assertCommunicationFailure)
    assert.notEqual(device.online, false)
  })

  it('a device with no known LAN IP is not marked offline by a single non-503 cloud error', async () => {
    const { platform } = commandHarness({
      cloudUp: true,
      lan: async () => true,
      cloud: async () => { throw new Error('boom') },
    })
    const device = { deviceId: 'd2', name: 'Fan', uiid: 1, channels: 1, ip: null, outlets: ['off'] }
    await assert.rejects(() => platform.command(device, 'single', true), assertCommunicationFailure)
    assert.notEqual(device.online, false)
    assert.notEqual(device.cloudOnline, false)
  })

  it('a cloud 503 marks offline only on the second consecutive failure', async () => {
    const { platform } = commandHarness({
      cloudUp: true,
      lan: async () => true,
      cloud: async () => { throw new Error('HTTP 503') },
    })
    const device = { deviceId: 'd3', name: 'Fan', uiid: 1, channels: 1, ip: null, outlets: ['off'] }
    await assert.rejects(() => platform.command(device, 'single', true), assertCommunicationFailure)
    assert.notEqual(device.online, false)
    await assert.rejects(() => platform.command(device, 'single', true), assertCommunicationFailure)
    assert.equal(device.online, false)
  })
})

describe('Fix 2: license purge policy', () => {
  function licensePlatform(dir, fetchImpl) {
    const p = new Platform(quietLog(), { licenseKey: TEST_KEY }, { on() {}, hap: { HapStatusError, HAPStatus } }, {
      licensePath: join(dir, 'license.json'),
      registryPath: join(dir, 'registry.json'),
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      fetchImpl,
    })
    return p
  }
  const bare = (status) => async () => ({ ok: false, status, json: async () => { throw new Error('not json') } })

  it('a bare 401/403 keeps the offline lease; a second one closer than 30 min is ignored; one 30+ min later purges', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-lic-'))
    const grant = signGrant()
    saveLicenseEnvelope(join(dir, 'license.json'), grant)
    const p = licensePlatform(dir, bare(403))
    let t = Date.now()
    p.now = () => t
    p.license = grant
    await p.refreshLicense()
    assert.notEqual(p.license, null, 'first bare 403 is transient')
    assert.notEqual(readLicenseEnvelope(join(dir, 'license.json')).grant, null)

    t += 5_000 // the boot double-refresh case: seconds apart
    await p.refreshLicense()
    t += 29 * 60 * 1000
    await p.refreshLicense()
    assert.notEqual(p.license, null, 'rejections inside 30 min of the first counted one are ignored')
    assert.notEqual(readLicenseEnvelope(join(dir, 'license.json')).grant, null)

    t += 2 * 60 * 1000 // now 31 min after the first counted rejection
    await p.refreshLicense()
    assert.equal(p.license, null, 'second counted bare 403 purges')
    assert.equal(readLicenseEnvelope(join(dir, 'license.json')).grant, null)
  })

  it('the cloud-up hook skips a refresh when one completed in the last 60 s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-lic-'))
    let fetches = 0
    const p = licensePlatform(dir, async () => {
      fetches += 1
      return { ok: false, status: 403, json: async () => { throw new Error('not json') } }
    })
    p.license = signGrant()
    await p.refreshLicense() // the boot refresh
    assert.equal(fetches, 1)
    assert.equal(p.refreshLicenseAfterCloudUp(), false)
    await sleep(10)
    assert.equal(fetches, 1, 'no second request seconds after boot')
    p.lastLicenseRefreshDoneAt = Date.now() - 61_000
    assert.equal(p.refreshLicenseAfterCloudUp(), true)
    await sleep(20)
    assert.equal(fetches, 2)
  })

  it('any other answer in between resets the count', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-lic-'))
    const grant = signGrant()
    saveLicenseEnvelope(join(dir, 'license.json'), grant)
    let mode = 'bare'
    const p = licensePlatform(dir, async () => {
      if (mode === 'net') throw new Error('ENOTFOUND')
      return { ok: false, status: 401, json: async () => ({}) }
    })
    p.license = grant
    let t = Date.now()
    p.now = () => t
    await p.refreshLicense()
    mode = 'net'
    t += 10 * 60 * 1000
    await p.refreshLicense()
    mode = 'bare'
    t += 40 * 60 * 1000
    await p.refreshLicense() // counts as a fresh first rejection: the network answer reset it
    assert.notEqual(p.license, null, 'non-consecutive 401s must not purge')
  })

  it('syncLicense reports a bare 401 as authRejected (not revoked), and the JSON verdict as revoked', async () => {
    const bareResult = await syncLicense({ licenseKey: TEST_KEY, bridgeId: TEST_BRIDGE_ID, fetchImpl: bare(401) })
    assert.equal(bareResult.revoked, false)
    assert.equal(bareResult.authRejected, true)
    const verdict = await syncLicense({
      licenseKey: TEST_KEY,
      bridgeId: TEST_BRIDGE_ID,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, active: false }) }),
    })
    assert.equal(verdict.revoked, true)
  })
})

describe('Fix 3: atomic license writes', () => {
  it('writes license.json through a tmp file + rename (new inode, mode 0600, no leftovers)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-atomic-'))
    const path = join(dir, 'license.json')
    const grant = signGrant()
    saveLicenseEnvelope(path, grant)
    const ino1 = statSync(path).ino
    saveLicenseEnvelope(path, grant, Date.now() + 1)
    const ino2 = statSync(path).ino
    assert.notEqual(ino1, ino2, 'rename swaps the inode; an in-place write would keep it')
    purgeLicenseEnvelope(path)
    assert.notEqual(statSync(path).ino, ino2)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(dir), ['license.json'])
    assert.equal(readLicenseEnvelope(path).grant, null)
  })
})

describe('Fix 4: clock high-water reset after a successful online check', () => {
  it('resets the persisted floor to server time, so a past forward clock jump no longer blocks commands', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-hw-'))
    const now = new Date()
    const grant = signGrant({ issuedAt: now })
    const p = new Platform(quietLog(), { licenseKey: TEST_KEY }, { on() {}, hap: { HapStatusError, HAPStatus } }, {
      licensePath: join(dir, 'license.json'),
      registryPath: join(dir, 'registry.json'),
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, status: 'active', grant, serverTime: now.toISOString() }),
      }),
    })
    p.license = grant
    p.highWaterMs = now.getTime() + 60 * DAY // clock once jumped 60 days forward
    assert.equal(p.mintCommandCapability('dev-1', now, { requirePro: true }), null, 'Pro locked out by the stale floor')
    assert.notEqual(p.mintCommandCapability('dev-1', now, { requirePro: false }), null, 'Free Core stays unlocked')
    await p.refreshLicense()
    assert.ok(p.highWaterMs <= now.getTime() + 1000, 'floor reset to server time')
    assert.ok(readLicenseEnvelope(join(dir, 'license.json')).highWaterMs <= now.getTime() + 1000)
    assert.notEqual(p.mintCommandCapability('dev-1', now, { requirePro: true }), null, 'Pro commands work again')
    p.shutdown()
  })
})

describe('Fix 4b: the unsigned serverTime never lowers the floor', () => {
  it('lowers it only to the signed grant issuedAt, even when serverTime claims an older date', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-hw2-'))
    const now = new Date()
    const grant = signGrant({ issuedAt: now })
    const p = new Platform(quietLog(), { licenseKey: TEST_KEY }, { on() {}, hap: { HapStatusError, HAPStatus } }, {
      licensePath: join(dir, 'license.json'),
      registryPath: join(dir, 'registry.json'),
      publicKeyPem: TEST_PUB_PEM,
      bridgeId: TEST_BRIDGE_ID,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, status: 'active', grant, serverTime: '2000-01-01T00:00:00Z' }),
      }),
    })
    p.license = grant
    p.highWaterMs = now.getTime() + 60 * DAY
    await p.refreshLicense()
    assert.equal(p.highWaterMs, now.getTime(), 'floor = signed issuedAt, not the forged serverTime')
    p.shutdown()
  })
})

describe('Fix 5: stable bridge id & license refresh on a refused command', () => {
  function bridgePlatform(dir, config = {}) {
    return new Platform(quietLog(), { licenseKey: TEST_KEY, ...config }, {
      on() {},
      user: { storagePath: () => dir },
      hap: { HapStatusError, HAPStatus },
    }, { registryPath: join(dir, 'registry.json') })
  }

  it('persists the currently computed id on first run and keeps returning it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-bid-'))
    const p = bridgePlatform(dir)
    const computed = p.candidateBridgeIds()[0]
    p.license = null // boot() has loaded the (absent) grant
    p.licenseEnvState = 'absent'
    assert.equal(p.bridgeId(), computed)
    const file = join(dir, 'ewelink-reach', 'bridge-id.json')
    assert.equal(existsSync(file), true)
    assert.equal(readPersistedBridgeId(file, ''), computed)
  })

  it('first run freezes the id the existing grant is bound to', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-bid-'))
    const p = bridgePlatform(dir, { _bridge: { username: '0E:11:22:33:44:55' } })
    const candidates = p.candidateBridgeIds()
    assert.ok(candidates.length > 1)
    const bound = candidates.at(-1)
    p.license = { bridgeId: bound }
    p.licenseEnvState = 'ok'
    assert.equal(p.bridgeId(), bound)
    assert.equal(readPersistedBridgeId(join(dir, 'ewelink-reach', 'bridge-id.json'), '0E:11:22:33:44:55'), bound)
  })

  it('a persisted id wins over whatever the hostname computes now', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-bid-'))
    const file = join(dir, 'ewelink-reach', 'bridge-id.json')
    const frozen = 'HB-0123456789ABCDEF01234567'
    persistBridgeId(file, '', frozen)
    const p = bridgePlatform(dir)
    p.license = null
    p.licenseEnvState = 'absent'
    assert.deepEqual(p.candidateBridgeIds(), [frozen])
    assert.equal(p.bridgeId(), frozen)
  })

  it('does not persist before boot() has read the cached grant', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-bid-'))
    const p = bridgePlatform(dir)
    p.bridgeId()
    assert.equal(existsSync(join(dir, 'ewelink-reach', 'bridge-id.json')), false)
  })

  it('boot freezes the id a cached grant is bound to even when it is not the first candidate, and commands work', async () => {
    const config = { _bridge: { username: '0E:11:22:33:44:55' } }
    let bound
    const { p, dir } = await makeHarness({
      devices: [plainDevice()],
      config,
      runtime: { bridgeId: undefined },
      prepare: (dir) => {
        const probe = new Platform(quietLog(), { licenseKey: TEST_KEY, ...config }, { on() {}, user: { storagePath: () => dir } }, {})
        const candidates = probe.candidateBridgeIds()
        assert.ok(candidates.length > 1)
        bound = candidates.at(-1)
        saveLicenseEnvelope(join(dir, 'lic.json'), signGrant({ bridgeId: bound }))
      },
    })
    const file = join(dir, 'ewelink-reach', 'bridge-id.json')
    assert.equal(readPersistedBridgeId(file, '0E:11:22:33:44:55'), bound)
    assert.equal(p.bridgeId(), bound)
    assert.notEqual(p.mintCommandCapability('dev-1'), null, 'the cached grant still verifies')
    p.shutdown()
  })

  it('a corrupt license.json on first boot freezes nothing; the next boot with a clean grant still works', async () => {
    const config = { _bridge: { username: '0E:11:22:33:44:55' } }
    let bound
    const first = await makeHarness({
      devices: [plainDevice()],
      config,
      runtime: { bridgeId: undefined },
      prepare: (dir) => {
        const probe = new Platform(quietLog(), { licenseKey: TEST_KEY, ...config }, { on() {}, user: { storagePath: () => dir } }, {})
        bound = probe.candidateBridgeIds().at(-1)
        writeFileSync(join(dir, 'lic.json'), '{"grant": {"v": 3, "bridgeId"')
      },
    })
    const file = join(first.dir, 'ewelink-reach', 'bridge-id.json')
    assert.equal(existsSync(file), false, 'unreadable license.json must not freeze candidates[0]')
    first.p.shutdown()

    // next boot (same storage): the license file is fine now and bound to a later candidate
    saveLicenseEnvelope(join(first.dir, 'lic.json'), signGrant({ bridgeId: bound }))
    let launch
    const api = {
      user: { storagePath: () => first.dir },
      hap: { uuid: { generate: (s) => `n-${s}` }, Categories: { SWITCH: 8, SENSOR: 10 }, Service: { Switch: 'Switch', MotionSensor: 'Motion', AccessoryInformation: 'Info' }, Characteristic: { On: 'On' }, HapStatusError, HAPStatus },
      platformAccessory: class { constructor(n, id) { this.displayName = n; this.UUID = id; this.context = {} } getService(t) { return t === 'Info' ? { setCharacteristic() { return this } } : { getCharacteristic: () => ({ onGet() {}, onSet() {}, updateValue() {} }) } } },
      registerPlatformAccessories() {},
      on(ev, fn) { if (ev === 'didFinishLaunching') launch = fn },
    }
    const p2 = new Platform(quietLog(), { licenseKey: TEST_KEY, autoDiscoverIps: false, ...config }, api, {
      registryPath: first.registryPath,
      licensePath: join(first.dir, 'lic.json'),
      historyPath: join(first.dir, 'history.json'),
      backfillLogPath: null,
      publicKeyPem: TEST_PUB_PEM,
      monitor: false,
    })
    await launch()
    assert.equal(readPersistedBridgeId(file, '0E:11:22:33:44:55'), bound)
    assert.notEqual(p2.mintCommandCapability('dev-1'), null)
    p2.shutdown()
  })

  it('readLicenseEnvelope tells absent, purged, unreadable and ok apart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-env-'))
    const path = join(dir, 'license.json')
    assert.equal(readLicenseEnvelope(path).state, 'absent')
    writeFileSync(path, '{not json')
    assert.equal(readLicenseEnvelope(path).state, 'unreadable')
    writeFileSync(path, '[]')
    assert.equal(readLicenseEnvelope(path).state, 'unreadable')
    purgeLicenseEnvelope(path)
    assert.equal(readLicenseEnvelope(path).state, 'purged')
    saveLicenseEnvelope(path, signGrant())
    assert.equal(readLicenseEnvelope(path).state, 'ok')
  })

  it('a Pro automation command refused for a missing grant triggers one license refresh, rate-limited to once per 5 minutes', async () => {
    const { platform } = commandHarness({ cloudUp: true, lan: async () => true, cloud: async () => {} })
    let fetches = 0
    platform.runtime.fetchImpl = async () => {
      fetches += 1
      throw new Error('ENOTFOUND')
    }
    platform.license = null
    const proOrigin = { direction: 'internal', source: 'auto_off', actor: 'Auto-Off Timer' }
    await assert.rejects(() => platform.command({ deviceId: 'd', name: 'D', uiid: 1, channels: 1 }, 'single', false, proOrigin), assertCommunicationFailure)
    await sleep(20)
    assert.equal(fetches, 1)
    await assert.rejects(() => platform.command({ deviceId: 'd', name: 'D', uiid: 1, channels: 1 }, 'single', false, proOrigin), assertCommunicationFailure)
    await sleep(20)
    assert.equal(fetches, 1, 'cooldown holds')
    platform.lastLicenseRefreshRequestAt = Date.now() - 6 * 60 * 1000
    await assert.rejects(() => platform.command({ deviceId: 'd', name: 'D', uiid: 1, channels: 1 }, 'single', false, proOrigin), assertCommunicationFailure)
    await sleep(20)
    assert.equal(fetches, 2)
  })
})

describe('Fix 6: mergeCloud ignores stale params of a cloud-offline device', () => {
  it('keeps live LAN state and the auto-off deadline when the cloud entry is online:false', async () => {
    const deadline = Date.now() + 30 * 60 * 1000
    const { p } = await makeHarness({
      devices: [plainDevice({ name: 'Trace living', ip: '192.168.0.9', outlets: ['on'], autoOffDeadlines: { 0: deadline } })],
      config: { autoOffDevices: ['Trace living'], autoOffMinutes: 30 },
    })
    const device = p.deviceById('dev-1')
    device.lanOnline = true
    device.online = true
    p.mergeCloud([{ deviceid: 'dev-1', name: 'Trace living', online: false, extra: { uiid: 1 }, params: { switch: 'off' } }])
    assert.equal(device.outlets[0], 'on', 'stale cloud OFF must not overwrite live LAN state')
    assert.equal(device.autoOffDeadlines?.[0], deadline, 'deadline must survive')
    assert.equal(p.autoOffTimers.has('dev-1:0'), true)

    // sanity: an online cloud entry still applies its params
    p.mergeCloud([{ deviceid: 'dev-1', name: 'Trace living', online: true, extra: { uiid: 1 }, params: { switch: 'off' } }])
    assert.equal(device.outlets[0], 'off')
    p.shutdown()
  })
})

describe('Fix 7: auto-off retries and boot ordering', () => {
  it('stops the 30s retry loop while unreachable and re-runs the overdue auto-off when the device returns', async () => {
    const { p } = await makeHarness({
      devices: [plainDevice({ name: 'Trace living', ip: '192.168.0.9', outlets: ['on'] })],
      config: { autoOffDevices: ['Trace living'], autoOffMinutes: 0.0005 },
      runtime: { autoOffMinWaitMs: 10, autoOffRetryMs: 20 },
    })
    const device = p.deviceById('dev-1')
    device.online = false
    device.lanOnline = false
    device.cloudOnline = false
    let calls = 0
    p.command = async () => {
      calls += 1
      throw p.communicationFailure()
    }
    p.syncAutoOffForOutlet(device, 0, true)
    await sleep(250)
    assert.equal(calls, 1, 'no retry loop while unreachable on LAN and cloud')
    assert.equal(p.autoOffTimers.has('dev-1:0'), false)

    p.command = async () => {
      calls += 1
      p.recordLocalState(device, 0, false)
    }
    p.setDeviceOnline(device, true, { source: 'test', silentHistory: true })
    await sleep(120)
    assert.equal(calls, 2, 'overdue auto-off runs once the device is back')
    assert.equal(device.outlets[0], 'off')
    p.shutdown()
  })

  async function bootWithStubs({ monitorFails = false, runtime = {}, devices }) {
    const realStart = LanControl.prototype.startMonitor
    const realSweep = LanControl.prototype.sweepMissing
    const realClose = LanControl.prototype.close
    const realCloudStart = CloudLink.prototype.start
    const realCloudStop = CloudLink.prototype.stop
    const state = { cloudStarts: 0, cloudAtCommand: [], commandAt: [] }
    LanControl.prototype.startMonitor = async () => { if (monitorFails) throw new Error('EADDRINUSE') }
    LanControl.prototype.sweepMissing = async () => {}
    LanControl.prototype.close = () => {}
    CloudLink.prototype.start = async function start() { state.cloudStarts += 1; return false }
    CloudLink.prototype.stop = () => {}
    const restore = () => {
      LanControl.prototype.startMonitor = realStart
      LanControl.prototype.sweepMissing = realSweep
      LanControl.prototype.close = realClose
      CloudLink.prototype.start = realCloudStart
      CloudLink.prototype.stop = realCloudStop
    }
    try {
      const h = await makeHarness({
        devices,
        config: { autoOffDevices: ['Trace living'], autoOffMinutes: 30 },
        runtime: { monitor: true, fetchImpl: async () => { throw new Error('offline') }, ...runtime },
      })
      return { ...h, state, restore }
    } catch (error) {
      restore()
      throw error
    }
  }

  it('overdue auto-off deadlines wait for the boot grace (cloud + LAN started) instead of firing 250ms after boot', async () => {
    const overdue = plainDevice({ name: 'Trace living', ip: '192.168.0.9', outlets: ['on'], autoOffDeadlines: { 0: Date.now() - 60_000 } })
    const t0 = Date.now()
    const { p, state, restore } = await bootWithStubs({
      devices: [overdue],
      runtime: { autoOffMinWaitMs: 10, autoOffBootGraceMs: 200 },
    })
    try {
      const fired = []
      p.command = async () => {
        fired.push({ at: Date.now() - t0, cloudExists: Boolean(p.cloud), cloudStarted: state.cloudStarts })
        p.recordLocalState(p.deviceById('dev-1'), 0, false)
      }
      p.syncAllAutoOffTimers(p.deviceById('dev-1')) // re-arm with the stub in place (boot already armed once)
      await sleep(100)
      assert.equal(fired.length, 0, 'must not fire inside the boot grace')
      await sleep(250)
      assert.equal(fired.length >= 1, true)
      assert.equal(fired[0].cloudExists, true)
      assert.equal(fired[0].cloudStarted, 1)
    } finally {
      p.shutdown()
      restore()
    }
  })
})

describe('Fix 8: shutdown flushes the pending registry save', () => {
  it('writes a change queued with saveSoon() before the process exits', async () => {
    const { p, registryPath } = await makeHarness({ devices: [plainDevice()] })
    p.deviceById('dev-1').name = 'Renamed before shutdown'
    p.saveSoon()
    p.shutdown()
    assert.equal(loadRegistry(registryPath)[0].name, 'Renamed before shutdown')
  })
})

describe('Fix 9: LAN monitor failure does not stop the cloud', () => {
  it('still starts the cloud when startMonitor() throws', async () => {
    const realStart = LanControl.prototype.startMonitor
    const realSweep = LanControl.prototype.sweepMissing
    const realClose = LanControl.prototype.close
    const realCloudStart = CloudLink.prototype.start
    const realCloudStop = CloudLink.prototype.stop
    let cloudStarts = 0
    LanControl.prototype.startMonitor = async () => { throw new Error('EADDRINUSE') }
    LanControl.prototype.sweepMissing = async () => {}
    LanControl.prototype.close = () => {}
    CloudLink.prototype.start = async () => { cloudStarts += 1; return false }
    CloudLink.prototype.stop = () => {}
    let p
    try {
      const h = await makeHarness({
        devices: [plainDevice()],
        runtime: { monitor: true, fetchImpl: async () => { throw new Error('offline') } },
      })
      p = h.p
      assert.equal(cloudStarts, 1)
      assert.ok(p.cloud)
    } finally {
      p?.shutdown()
      LanControl.prototype.startMonitor = realStart
      LanControl.prototype.sweepMissing = realSweep
      LanControl.prototype.close = realClose
      CloudLink.prototype.start = realCloudStart
      CloudLink.prototype.stop = realCloudStop
    }
  })
})

describe('Fix 10: cloud runtime status no longer rewrites cloud-control.json', () => {
  it('writes cloud-status.json and leaves the UI-owned control file byte-for-byte untouched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-status-'))
    const controlPath = join(dir, 'cloud-control.json')
    const statusPath = join(dir, 'cloud-status.json')
    writeCloudControl(controlPath, { paused: false, autoReconnect: true, updatedAt: 123 })
    const before = readFileSync(controlPath, 'utf8')
    const p = new Platform(quietLog(), {}, { on() {}, hap: {} }, {
      registryPath: join(dir, 'registry.json'),
      cloudControlPath: controlPath,
      cloudStatusPath: statusPath,
    })
    p.persistCloudRuntimeState({ up: true, paused: false, autoReconnect: true, hasCredentials: true, lastReason: null })
    assert.equal(readFileSync(controlPath, 'utf8'), before)
    assert.equal(readCloudControl(controlPath).runtime, null)
    assert.equal(readCloudStatus(statusPath).cloudUp, true)
  })

  it('defaults the status file to <storage>/ewelink-reach/cloud-status.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-pfix-status-'))
    const p = new Platform(quietLog(), {}, { on() {}, user: { storagePath: () => dir }, hap: {} }, {})
    assert.equal(p.cloudStatusFilePath(), join(dir, 'ewelink-reach', 'cloud-status.json'))
    p.persistCloudRuntimeState({ up: false })
    assert.equal(readCloudStatus(join(dir, 'ewelink-reach', 'cloud-status.json')).cloudUp, false)
    assert.equal(existsSync(join(dir, 'ewelink-reach', 'cloud-control.json')), false)
  })
})

function frame(text) {
  const payload = Buffer.from(text)
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
}

describe('Fix 11: Frigate motion controller', () => {
  it('resets motionActive for every camera when the WebSocket closes, so the timer can expire', async () => {
    let serverSocket
    const server = http.createServer()
    server.on('upgrade', (_req, socket) => {
      serverSocket = socket
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      // sent after the handshake has been consumed by the client's 'upgrade' handler
      setTimeout(() => socket.write(frame(JSON.stringify({ topic: 'cam1/person/active', payload: '1' }))), 50)
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const ctl = new FrigateMotionController({
      rules: [{ camera: 'cam1', devices: ['x'], timeoutMinutes: 1 }],
      frigateUrl: `http://127.0.0.1:${server.address().port}`,
      internalKey: 'k',
    })
    try {
      ctl.start()
      await sleep(150)
      assert.equal(ctl.state.get('cam1').motionActive, true)
      serverSocket.destroy()
      await sleep(150)
      assert.equal(ctl.state.get('cam1').motionActive, false, 'stale motion must not hold the lights on forever')
    } finally {
      ctl.stop()
      server.close()
    }
  })

  it('clears the per-label object counts when the WebSocket closes, so a reconnect starts from zero', async () => {
    let serverSocket
    const server = http.createServer()
    server.on('upgrade', (_req, socket) => {
      serverSocket = socket
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      setTimeout(() => {
        socket.write(frame(JSON.stringify({ topic: 'cam1/person/active', payload: '1' })))
        socket.write(frame(JSON.stringify({ topic: 'cam1/cat/active', payload: '1' })))
      }, 50)
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const ctl = new FrigateMotionController({
      rules: [{ camera: 'cam1', devices: ['x'], timeoutMinutes: 1, objects: ['person', 'cat'] }],
      frigateUrl: `http://127.0.0.1:${server.address().port}`,
      internalKey: 'k',
      onTrigger: async () => {},
    })
    try {
      ctl.start()
      await sleep(150)
      const entry = ctl.state.get('cam1')
      assert.equal(entry.objectCounts.size, 2)
      serverSocket.destroy()
      await sleep(150)
      assert.equal(entry.objectCounts.size, 0)
      assert.equal(entry.motionActive, false)
    } finally {
      ctl.stop()
      server.close()
    }
  })

  it('does not lose a first frame that arrives in the same chunk as the 101 response', async () => {
    const server = http.createServer()
    server.on('upgrade', (_req, socket) => {
      socket.write(Buffer.concat([
        Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'),
        frame(JSON.stringify({ topic: 'cam1/person/active', payload: '1' })),
      ]))
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const ctl = new FrigateMotionController({
      rules: [{ camera: 'cam1', devices: ['x'], timeoutMinutes: 1 }],
      frigateUrl: `http://127.0.0.1:${server.address().port}`,
      internalKey: 'k',
      onTrigger: async () => {},
    })
    try {
      ctl.start()
      await sleep(200)
      assert.equal(ctl.state.get('cam1').motionActive, true)
    } finally {
      ctl.stop()
      server.close()
    }
  })

  it('a motion event during the TV check wins: no turn-off, the newer timer stays armed and nothing leaks', async () => {
    let nowMs = 1_000_000
    const expired = []
    let releaseTv
    const ctl = new FrigateMotionController({
      rules: [{ camera: 'cam1', devices: ['x'], timeoutMinutes: 1, tvGuard: { host: '1.2.3.4' } }],
      frigateUrl: 'http://127.0.0.1:1',
      now: () => nowMs,
      checkTv: () => new Promise((resolve) => { releaseTv = () => resolve(false) }),
      onTrigger: async () => {},
      onExpire: async (_rule, meta) => { expired.push(meta.camera) },
    })
    ctl.onMotionDetected('cam1')
    const entry = ctl.state.get('cam1')
    clearTimeout(entry.timer)
    nowMs += 61_000
    const pending = ctl.handleTimerExpired('cam1')
    // new motion arrives while the TV check is still in flight (same clock value on purpose)
    ctl.onMotionDetected('cam1')
    const rearmed = entry.timer
    releaseTv()
    await pending
    assert.deepEqual(expired, [], 'must not turn the lights off')
    assert.equal(entry.timer, rearmed, 'the newer timer is untouched')
    assert.ok(entry.deadlineMs > nowMs)
    ctl.stop()
  })

  it('still turns off when no new motion arrives during the TV check', async () => {
    let nowMs = 2_000_000
    const expired = []
    const ctl = new FrigateMotionController({
      rules: [{ camera: 'cam1', devices: ['x'], timeoutMinutes: 1, tvGuard: { host: '1.2.3.4' } }],
      frigateUrl: 'http://127.0.0.1:1',
      now: () => nowMs,
      checkTv: async () => false,
      onTrigger: async () => {},
      onExpire: async (_rule, meta) => { expired.push(meta.camera) },
    })
    ctl.onMotionDetected('cam1')
    clearTimeout(ctl.state.get('cam1').timer)
    nowMs += 61_000
    await ctl.handleTimerExpired('cam1')
    assert.deepEqual(expired, ['cam1'])
    ctl.stop()
  })

  it('pollTvGuards does not re-arm a deadline cleared while checkTv was in flight', async () => {
    let releaseTv
    const ctl = new FrigateMotionController({
      rules: [{ camera: 'cam1', devices: ['x'], timeoutMinutes: 1, tvGuard: { host: '1.2.3.4' } }],
      frigateUrl: 'http://127.0.0.1:1',
      checkTv: () => new Promise((resolve) => { releaseTv = () => resolve(true) }),
      onTrigger: async () => {},
    })
    ctl.onMotionDetected('cam1')
    const pending = ctl.pollTvGuards()
    ctl.reconcile(() => false)
    assert.equal(ctl.state.get('cam1').deadlineMs, 0)
    releaseTv()
    await pending
    assert.equal(ctl.state.get('cam1').deadlineMs, 0, 'cleared deadline must stay cleared')
    ctl.stop()
  })

  it('probeAirPlayStatusFlags extracts statusFlags even when the binary plist contains <data> keys', async () => {
    if (process.platform !== 'darwin') return
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>statusFlags</key><integer>2628</integer>
  <key>pk</key><data>AQIDBA==</data>
</dict></plist>`
    const bplist = execFileSync('plutil', ['-convert', 'binary1', '-o', '-', '-'], { input: xml })
    const server = net.createServer((socket) => {
      socket.once('data', () => {
        const hdr = `RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Type: application/x-apple-binary-plist\r\nContent-Length: ${bplist.length}\r\n\r\n`
        socket.write(Buffer.concat([Buffer.from(hdr), bplist]))
      })
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    try {
      const flags = await probeAirPlayStatusFlags('127.0.0.1', server.address().port, 1500)
      assert.equal(flags, 2628)
      assert.equal((flags & 0x800) !== 0, true)
    } finally {
      server.close()
    }
  })
})

describe('Fix 12: config.schema.json', () => {
  it('declares allowEmptyCloudPrune (boolean) and frigateInternalKey (string, password)', () => {
    const schema = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'config.schema.json'), 'utf8'))
    const props = schema.schema.properties
    assert.equal(props.allowEmptyCloudPrune.type, 'boolean')
    assert.equal(props.frigateInternalKey.type, 'string')
    assert.equal(props.frigateInternalKey['x-schema-form'].type, 'password')
    const text = JSON.stringify(schema.layout)
    assert.ok(text.includes('allowEmptyCloudPrune') && text.includes('frigateInternalKey'))
  })
})

describe('Fix 13: Frigate motion auto-off deadlines survive a restart and follow every state source', () => {
  const rule = { camera: 'cam1', devices: ['kitchen'], timeoutMinutes: 60 }

  it('a restart with a persisted deadline re-arms the timer from it and expires, clearing the saved deadline', async () => {
    let nowMs = 5_000_000
    const saved = []
    const expired = []
    const ctl = new FrigateMotionController({
      rules: [{ ...rule, timeoutMinutes: 60 }],
      now: () => nowMs,
      loadDeadlines: () => ({ cam1: nowMs + 80 }),
      saveDeadlines: (m) => saved.push({ ...m }),
      onExpire: async (_r, meta) => { expired.push(meta.camera) },
    })
    ctl.reconcile(() => true)
    const entry = ctl.state.get('cam1')
    assert.equal(entry.deadlineMs, 5_000_080, 'the persisted deadline is used, not a fresh full timeout')
    assert.ok(entry.timer)
    nowMs += 100
    await sleep(150)
    assert.deepEqual(expired, ['cam1'])
    assert.deepEqual(saved.at(-1), {}, 'the expired deadline is removed from the file')
    ctl.stop()
  })

  it('a persisted deadline that is already past expires right away (and still respects the TV guard)', async () => {
    const nowMs = 6_000_000
    const expired = []
    const ctl = new FrigateMotionController({
      rules: [{ ...rule, tvGuard: { host: '1.2.3.4' } }],
      now: () => nowMs,
      loadDeadlines: () => ({ cam1: nowMs - 3_600_000 }),
      checkTv: async () => true,
      onExpire: async (_r, meta) => { expired.push(meta.camera) },
    })
    ctl.reconcile(() => true)
    await sleep(120)
    assert.deepEqual(expired, [], 'TV is ON: the overdue deadline is extended, not turned off')
    assert.equal(ctl.state.get('cam1').deadlineMs, nowMs + 3_600_000)
    ctl.stop()
  })

  it('a restart with the light ON and no saved deadline arms a full timeout; a light that is OFF stays unarmed and its stale deadline is dropped', () => {
    const nowMs = 7_000_000
    const saved = []
    const ctl = new FrigateMotionController({
      rules: [rule, { camera: 'cam2', devices: ['hall'], timeoutMinutes: 30 }],
      now: () => nowMs,
      loadDeadlines: () => ({ cam2: nowMs + 1000 }),
      saveDeadlines: (m) => saved.push({ ...m }),
    })
    ctl.reconcile((r) => r.camera === 'cam1')
    assert.equal(ctl.state.get('cam1').deadlineMs, nowMs + 3_600_000)
    assert.equal(ctl.state.get('cam2').deadlineMs, 0)
    assert.deepEqual(saved.at(-1), { cam1: nowMs + 3_600_000 })
    ctl.stop()
  })

  it('an ON from any other source arms the timer once, an OFF clears it, an unaffected rule is left alone', () => {
    const nowMs = 8_000_000
    const ctl = new FrigateMotionController({
      rules: [rule, { camera: 'cam2', devices: ['hall'], timeoutMinutes: 30 }],
      now: () => nowMs,
    })
    ctl.reconcile((r) => (r.camera === 'cam1' ? true : undefined))
    const first = ctl.state.get('cam1').timer
    assert.equal(ctl.state.get('cam1').deadlineMs, nowMs + 3_600_000)
    assert.equal(ctl.state.get('cam2').deadlineMs, 0, 'cam2 is not touched')
    ctl.reconcile((r) => (r.camera === 'cam1' ? true : undefined))
    assert.equal(ctl.state.get('cam1').timer, first, 'a repeated ON report never re-arms or extends the deadline')
    ctl.reconcile((r) => (r.camera === 'cam1' ? false : undefined))
    assert.equal(ctl.state.get('cam1').deadlineMs, 0)
    assert.equal(ctl.state.get('cam1').timer, null)
    ctl.stop()
  })

  it('writes the deadline when motion arms it, debounces extensions and flushes them on stop()', async () => {
    let nowMs = 9_000_000
    const saved = []
    const ctl = new FrigateMotionController({
      rules: [rule],
      now: () => nowMs,
      saveDeadlines: (m) => saved.push({ ...m }),
      onTrigger: async () => {},
    })
    ctl.onMotionDetected('cam1')
    assert.deepEqual(saved, [{ cam1: nowMs + 3_600_000 }], 'first arm is written at once')
    nowMs += 5000
    ctl.onMotionDetected('cam1')
    assert.equal(saved.length, 1, 'a sliding extension is debounced')
    ctl.stop()
    assert.deepEqual(saved.at(-1), { cam1: nowMs + 3_600_000 }, 'stop() flushes the pending extension')
  })

  it('registry helpers round-trip atomically and treat a torn or missing file as no deadlines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reach-md-'))
    const file = join(dir, 'ewelink-reach', 'motion-deadlines.json')
    assert.deepEqual(loadMotionDeadlines(file), {})
    saveMotionDeadlines(file, { cam1: 123, bad: 'x' })
    assert.deepEqual(loadMotionDeadlines(file), { cam1: 123 })
    assert.equal(readdirSync(join(dir, 'ewelink-reach')).some((f) => f.endsWith('.tmp')), false)
    writeFileSync(file, '{"deadlines": {"cam1": 1')
    assert.deepEqual(loadMotionDeadlines(file), {})
  })

  async function bootMotion({ devices, persisted = null, grace = 0, rules }) {
    const real = {
      start: LanControl.prototype.startMonitor,
      sweep: LanControl.prototype.sweepMissing,
      close: LanControl.prototype.close,
      cloudStart: CloudLink.prototype.start,
      cloudStop: CloudLink.prototype.stop,
    }
    LanControl.prototype.startMonitor = async () => {}
    LanControl.prototype.sweepMissing = async () => {}
    LanControl.prototype.close = () => {}
    CloudLink.prototype.start = async () => false
    CloudLink.prototype.stop = () => {}
    const restore = () => {
      LanControl.prototype.startMonitor = real.start
      LanControl.prototype.sweepMissing = real.sweep
      LanControl.prototype.close = real.close
      CloudLink.prototype.start = real.cloudStart
      CloudLink.prototype.stop = real.cloudStop
    }
    try {
      const h = await makeHarness({
        devices,
        config: { frigateUrl: 'http://127.0.0.1:1', frigateInternalKey: 'k', frigateMotionRules: rules || [rule] },
        runtime: { monitor: true, fetchImpl: async () => { throw new Error('offline') }, autoOffBootGraceMs: grace },
        prepare: (dir) => {
          if (!persisted) return
          mkdirSync(join(dir, 'ewelink-reach'), { recursive: true })
          saveMotionDeadlines(join(dir, 'ewelink-reach', 'motion-deadlines.json'), persisted)
        },
      })
      return { ...h, restore, file: join(h.dir, 'ewelink-reach', 'motion-deadlines.json') }
    } catch (error) {
      restore()
      throw error
    }
  }

  it('Platform: kitchen found ON after a restart with an overdue persisted deadline is turned off after the boot grace', async () => {
    const { p, restore, file } = await bootMotion({
      devices: [plainDevice({ name: 'kitchen', ip: '192.168.0.9', outlets: ['on'] })],
      persisted: { cam1: Date.now() - 60_000 },
      grace: 200,
    })
    try {
      const calls = []
      p.command = async (device, outlet, on) => {
        calls.push({ outlet, on })
        p.recordLocalState(device, outlet === 'single' ? 0 : outlet, on)
      }
      await sleep(80)
      assert.equal(calls.length, 0, 'waits for LAN + cloud like the auto-off boot grace')
      await sleep(300)
      assert.deepEqual(calls, [{ outlet: 'single', on: false }])
      assert.deepEqual(loadMotionDeadlines(file), {})
    } finally {
      p.shutdown()
      restore()
    }
  })

  it('Platform: kitchen ON after a restart with nothing persisted gets the full timeout, saved to disk', async () => {
    const { p, restore, file } = await bootMotion({
      devices: [plainDevice({ name: 'kitchen', outlets: ['on'] })],
    })
    try {
      const entry = p.frigateMotion.state.get('cam1')
      const left = entry.deadlineMs - Date.now()
      assert.ok(left > 59 * 60_000 && left <= 60 * 60_000, `deadline ~60m away, got ${left}`)
      const onDisk = loadMotionDeadlines(file)
      assert.equal(onDisk.cam1, entry.deadlineMs)
    } finally {
      p.shutdown()
      restore()
    }
  })

  it('Platform: a light turned ON by Apple Home / wall switch / cloud (not motion) arms its channel rule only, and OFF clears it', async () => {
    const hall = {
      deviceId: 'hall-1', name: 'Hall', uiid: 4, model: 'MULTI', ip: null, lanKey: 'k', channels: 4,
      names: { 1: 'Hall one', 2: 'Hall two' }, outlets: ['off', 'off', 'off', 'off'],
    }
    const { p, restore, file } = await bootMotion({
      devices: [hall],
      rules: [{ camera: 'cam1', devices: ['Hall two'], timeoutMinutes: 60 }],
    })
    try {
      const device = p.deviceById('hall-1')
      const entry = p.frigateMotion.state.get('cam1')
      assert.equal(entry.deadlineMs, 0, 'everything is OFF after boot: nothing armed')
      p.recordLocalState(device, 0, true)
      assert.equal(entry.deadlineMs, 0, 'sibling channel one must not arm the channel-two rule')
      p.apply('hall-1', { switches: [{ outlet: 1, switch: 'on' }] }, { transport: 'cloud', source: 'physical', silentHistory: true })
      assert.ok(entry.deadlineMs > Date.now() + 59 * 60_000, 'external ON arms now + timeout')
      assert.equal(loadMotionDeadlines(file).cam1, entry.deadlineMs)
      p.apply('hall-1', { switches: [{ outlet: 1, switch: 'off' }] }, { transport: 'cloud', source: 'physical', silentHistory: true })
      assert.equal(entry.deadlineMs, 0)
      assert.deepEqual(loadMotionDeadlines(file), {})
    } finally {
      p.shutdown()
      restore()
    }
  })
})

describe('Fix 14: Manual-off cooldown, post-auto-off IR settling, and live UI motion deadlines', () => {
  it('manual OFF blocks Frigate re-triggering during manualOffCooldownSeconds (60s default) and resumes afterwards', () => {
    let nowMs = 10_000_000
    const triggers = []
    const logs = []
    const ctl = new FrigateMotionController({
      rules: [{ camera: 'tenda_cam4', devices: ['Reception left', 'Reception right'], timeoutMinutes: 60 }],
      now: () => nowMs,
      log: (line) => logs.push(line),
      onTrigger: async (_rule, meta) => { triggers.push([meta.camera, nowMs]) },
    })

    // Initial motion turns lights ON
    ctl.handleWsMessage(moving('tenda_cam4'))
    assert.equal(triggers.length, 1)

    // User manually turns Reception right OFF, then 1.3s later Reception left OFF
    nowMs += 30_000
    ctl.noteManualOff((r) => r.camera === 'tenda_cam4', 'apple_home')
    ctl.reconcile(() => true) // Reception left still ON for 1.3s — must NOT cancel manual-off cooldown!
    nowMs += 1300
    ctl.noteManualOff((r) => r.camera === 'tenda_cam4', 'apple_home')
    ctl.reconcile(() => false)
    assert.equal(ctl.state.get('tenda_cam4').deadlineMs, 0)

    // 1.9s later (delayed RTSP exit frame + IR chair flash): MUST NOT turn back ON!
    nowMs += 1900
    ctl.handleWsMessage({ topic: 'tenda_cam4/person/active', payload: '1' })
    ctl.handleWsMessage(moving('tenda_cam4'))
    assert.equal(triggers.length, 1, 'motion during 60s manual-off cooldown must not turn light back ON')
    assert.equal(ctl.state.get('tenda_cam4').deadlineMs, 0)

    // Still inside 60s window (58s after second OFF)
    nowMs += 56_000
    ctl.handleWsMessage(moving('tenda_cam4'))
    assert.equal(triggers.length, 1)

    // After 60s manual-off cooldown expires, real person walking in triggers immediately
    nowMs += 3000
    ctl.handleWsMessage(moving('tenda_cam4'))
    assert.equal(triggers.length, 2, 'motion after cooldown must turn light ON')
    assert.ok(logs.some((l) => l.includes('manual OFF — pausing motion turn-on for 60s')))
    ctl.stop()
  })

  it('manual ON immediately cancels an active manual-off cooldown, and repeat motion logs timer reset rate-limited to 60s', () => {
    let nowMs = 20_000_000
    const triggers = []
    const logs = []
    const ctl = new FrigateMotionController({
      rules: [{ camera: 'tenda_cam4', devices: ['Reception left', 'Reception right'], timeoutMinutes: 60 }],
      now: () => nowMs,
      log: (line) => logs.push(line),
      onTrigger: async (_rule, meta) => { triggers.push([meta.camera, nowMs]) },
    })

    ctl.noteManualOff((r) => r.camera === 'tenda_cam4', 'apple_home')
    assert.ok(ctl.getStatus()[0].suppressUntilMs > nowMs)

    // User manually turns light back ON 5s later -> cooldown cancelled & timer armed
    nowMs += 5000
    ctl.noteManualOn((r) => r.camera === 'tenda_cam4')
    ctl.reconcile(() => true)
    assert.equal(ctl.getStatus()[0].suppressUntilMs, null)
    assert.equal(ctl.state.get('tenda_cam4').deadlineMs, nowMs + 3_600_000)

    // Motion 10s later extends deadline silently without log spam
    nowMs += 10_000
    ctl.handleWsMessage(moving('tenda_cam4'))
    assert.equal(ctl.state.get('tenda_cam4').deadlineMs, nowMs + 3_600_000)
    assert.equal(logs.filter((l) => l.includes('timer reset to 60m')).length, 0)

    // Motion >= 60s after initial arm logs a visible timer reset line once
    nowMs += 55_000
    ctl.handleWsMessage(moving('tenda_cam4'))
    assert.equal(ctl.state.get('tenda_cam4').deadlineMs, nowMs + 3_600_000)
    assert.equal(logs.filter((l) => l.includes('timer reset to 60m')).length, 1)
    ctl.stop()
  })

  it('auto-off expiry avoids bogus mid-expire reconcile re-arm, suppresses 15s IR chair bounce, and retries in <=60s on partial OFF failure', async () => {
    let nowMs = 30_000_000
    const logs = []
    const triggers = []
    let leftOn = true
    let rightOn = true
    let failRightOff = false

    const ctl = new FrigateMotionController({
      rules: [{ camera: 'tenda_cam4', devices: ['Reception left', 'Reception right'], timeoutMinutes: 60 }],
      now: () => nowMs,
      log: (line) => logs.push(line),
      isRuleOn: () => leftOn || rightOn,
      onTrigger: async () => { leftOn = true; rightOn = true; triggers.push(nowMs) },
      onExpire: async () => {
        // Simulate Reception left finishing OFF first while Reception right is still ON in flight
        leftOn = false
        ctl.reconcile(() => leftOn || rightOn)
        if (!failRightOff) {
          rightOn = false
          ctl.reconcile(() => leftOn || rightOn)
        }
      },
    })

    ctl.reconcile(() => true)
    logs.length = 0 // clear initial boot arm log
    nowMs += 3_600_000
    await ctl.handleTimerExpired('tenda_cam4')

    assert.equal(leftOn, false)
    assert.equal(rightOn, false)
    assert.equal(logs.some((l) => l.includes('is ON without an armed timer')), false, 'must not emit spurious mid-expire re-arm log')
    assert.equal(ctl.state.get('tenda_cam4').deadlineMs, 0)

    // 6s later: IR cut-filter flash detects static foreground chair as active person -> suppressed!
    nowMs += 6000
    ctl.handleWsMessage(moving('tenda_cam4'))
    assert.equal(triggers.length, 0, '6s post-auto-off IR flash must not re-light')

    // 16s after auto-off: real person walks in -> turns ON!
    nowMs += 10_000
    ctl.handleWsMessage(moving('tenda_cam4'))
    assert.equal(triggers.length, 1, 'real motion after 15s IR settle turns light ON')

    // Now simulate Reception right failing to turn off on the next expiry -> retries in 60s
    failRightOff = true
    nowMs += 3_600_000
    await ctl.handleTimerExpired('tenda_cam4')
    assert.equal(rightOn, true)
    assert.equal(ctl.state.get('tenda_cam4').deadlineMs, nowMs + 60_000, 'failed OFF must arm a 60s retry instead of stranding light ON')
    ctl.stop()
  })

  it('Platform + Homebridge UI: Apple Home & wall-switch OFF arm manual-off cooldown, failed OFF reverts it, and UI exposes sanitized motion state', async () => {
    const recLeft = plainDevice({ deviceId: 'rec-l', name: 'Reception left', uiid: 138, ip: '192.168.0.109', outlets: ['on'] })
    const recRight = plainDevice({ deviceId: 'rec-r', name: 'Reception right', uiid: 138, ip: '192.168.0.178', outlets: ['on'] })
    const real = {
      start: LanControl.prototype.startMonitor,
      sweep: LanControl.prototype.sweepMissing,
      close: LanControl.prototype.close,
      sendSwitch: LanControl.prototype.sendSwitch,
      cloudStart: CloudLink.prototype.start,
      cloudStop: CloudLink.prototype.stop,
    }
    let failLan = false
    LanControl.prototype.startMonitor = async () => {}
    LanControl.prototype.sweepMissing = async () => {}
    LanControl.prototype.close = () => {}
    LanControl.prototype.sendSwitch = async () => {
      if (failLan) throw new Error('LAN timeout')
    }
    CloudLink.prototype.start = async () => false
    CloudLink.prototype.stop = () => {}

    const ruleCfg = {
      camera: 'tenda_cam4',
      devices: ['Reception left', 'Reception right'],
      timeoutMinutes: 60,
      tvGuard: { host: '192.168.0.132', credentials: 'SECRET-CREDS' },
    }

    const h = await makeHarness({
      devices: [recLeft, recRight],
      config: {
        frigateUrl: 'http://127.0.0.1:1',
        frigateInternalKey: 'SUPER-SECRET-KEY',
        frigateMotionRules: [ruleCfg],
      },
      runtime: {
        monitor: true,
        fetchImpl: async () => { throw new Error('offline') },
      },
      prepare: (dir) => {
        saveLicenseEnvelope(join(dir, 'lic.json'), signGrant())
        writeFileSync(join(dir, 'config.json'), JSON.stringify({
          platforms: [{
            platform: 'eWeLink',
            frigateInternalKey: 'SUPER-SECRET-KEY',
            frigateMotionRules: [ruleCfg],
          }],
        }))
      },
    })

    try {
      const { p, dir } = h
      const mdFile = join(dir, 'ewelink-reach', 'motion-deadlines.json')

      // 1) Failed manual OFF when both switches remain ON must NOT leave cooldown stuck
      failLan = true
      await assert.rejects(
        () => p.command(p.deviceById('rec-r'), 'single', false, { direction: 'internal', source: 'apple_home', actor: 'Apple Home' }),
        assertCommunicationFailure,
      )
      assert.equal(p.frigateMotion.getStatus()[0].suppressUntilMs, null, 'failed OFF with lights still ON reverts cooldown')

      // 2) Successful manual OFF from Apple Home arms 60s cooldown & blocks Frigate turn-on
      failLan = false
      await p.command(p.deviceById('rec-r'), 'single', false, { direction: 'internal', source: 'apple_home', actor: 'Apple Home' })
      await p.command(p.deviceById('rec-l'), 'single', false, { direction: 'internal', source: 'apple_home', actor: 'Apple Home' })
      assert.equal(p.deviceById('rec-r').outlets[0], 'off')
      assert.equal(p.deviceById('rec-l').outlets[0], 'off')
      assert.ok(p.frigateMotion.getStatus()[0].suppressUntilMs > Date.now() + 50_000)

      p.frigateMotion.handleWsMessage(moving('tenda_cam4'))
      await sleep(50)
      assert.equal(p.deviceById('rec-l').outlets[0], 'off', 'Frigate motion 2s after Apple Home manual OFF must NOT turn light back ON')
      assert.equal(p.deviceById('rec-r').outlets[0], 'off')

      // 3) External wall-switch ON cancels cooldown immediately and arms deadline
      p.apply('rec-l', { switches: [{ outlet: 0, switch: 'on' }] }, { transport: 'cloud', userAgent: 'device' })
      assert.equal(p.frigateMotion.getStatus()[0].suppressUntilMs, null)
      assert.ok(p.frigateMotion.state.get('tenda_cam4').deadlineMs > Date.now() + 59 * 60_000)

      // 4) Dashboard data exposes motion deadlines + sanitized rules with zero secret leakage
      const uiMod = await import('../homebridge-ui/server.js')
      assert.equal(typeof uiMod.buildDashboardData, 'function')
      assert.equal(typeof registryMod.loadMotionState, 'function')
      const dash = uiMod.buildDashboardData(dir)
      assert.equal(dash.rules.frigateMotionRules.length, 1)
      assert.equal(dash.rules.frigateMotionRules[0].camera, 'tenda_cam4')
      assert.equal(JSON.stringify(dash).includes('SECRET-CREDS'), false)
      assert.equal(JSON.stringify(dash).includes('SUPER-SECRET-KEY'), false)
      assert.ok(dash.motion.deadlines.tenda_cam4 > Date.now())
      assert.deepEqual(registryMod.loadMotionState(mdFile).deadlines, dash.motion.deadlines)

      // 5) External wall-switch OFF also arms manual-off cooldown
      p.apply('rec-l', { switches: [{ outlet: 0, switch: 'off' }] }, { transport: 'cloud', userAgent: 'device' })
      assert.ok(p.frigateMotion.getStatus()[0].suppressUntilMs > Date.now() + 50_000)
      assert.equal(registryMod.loadMotionState(mdFile).meta.tenda_cam4.suppressReason, 'wall_switch')
    } finally {
      h.p.shutdown()
      LanControl.prototype.startMonitor = real.start
      LanControl.prototype.sweepMissing = real.sweep
      LanControl.prototype.close = real.close
      LanControl.prototype.sendSwitch = real.sendSwitch
      CloudLink.prototype.start = real.cloudStart
      CloudLink.prototype.stop = real.cloudStop
    }
  })
})

describe('Fix 17: a short cloud drop is confirmed before "No Response"', () => {
  async function onlineSwitch() {
    const { p } = await makeHarness({ devices: [plainDevice({ name: 'Master top', ip: '192.168.0.161', outlets: ['on'] })] })
    p.offlineConfirmDelaysMs = [15, 15, 15]
    const device = p.deviceById('dev-1')
    Object.assign(device, { online: true, cloudOnline: true, lanOnline: true })
    return { p, device }
  }

  it('keeps the button working when the switch answers again within the confirm window', async () => {
    const { p, device } = await onlineSwitch()
    let probes = 0
    p.lan.probeReachable = async () => { probes += 1; return probes >= 3 }
    p.apply('dev-1', { online: false }, { transport: 'cloud' })
    await sleep(10)
    assert.equal(device.online, true, 'one missed probe is not proof the switch is gone')
    assert.equal(p.isDeviceReachable(device), true)
    await sleep(90)
    assert.equal(device.online, true)
    assert.equal(probes, 3, 'probing stops at the first answer')
    p.shutdown()
  })

  it('stops probing when the cloud reports the switch online again', async () => {
    const { p, device } = await onlineSwitch()
    let probes = 0
    p.lan.probeReachable = async () => { probes += 1; return false }
    p.apply('dev-1', { online: false }, { transport: 'cloud' })
    await sleep(5)
    p.apply('dev-1', { online: true }, { transport: 'cloud' })
    await sleep(80)
    assert.equal(device.online, true)
    assert.equal(probes, 1)
    p.shutdown()
  })

  it('still marks a really unplugged switch as No Response once every probe misses', async () => {
    const { p, device } = await onlineSwitch()
    p.lan.probeReachable = async () => false
    p.apply('dev-1', { online: false }, { transport: 'cloud' })
    await sleep(120)
    assert.equal(device.online, false)
    assert.equal(p.isDeviceReachable(device), false)
    p.shutdown()
  })
})

describe('Fix 18: mDNS on a Mac with several IPv4 aliases', () => {
  it('does not log "already a member" every 5 seconds but keeps real warnings', async () => {
    const { EventEmitter } = await import('node:events')
    const lines = []
    const lan = new LanControl({ log: (line) => lines.push(line) })
    const mdns = Object.assign(new EventEmitter(), { query() {}, destroy() {} })
    await lan.startMonitor(() => mdns)
    lan.log = (line) => lines.push(line)
    mdns.emit('warning', Object.assign(new Error('addMembership EADDRINUSE'), { code: 'EADDRINUSE', syscall: 'addMembership' }))
    mdns.emit('warning', Object.assign(new Error('addMembership ENODEV'), { code: 'ENODEV', syscall: 'addMembership' }))
    lan.close()
    assert.deepEqual(lines, ['LAN mDNS warning: addMembership ENODEV'])
  })
})
