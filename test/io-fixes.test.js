import { fork } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'

import { CloudLink } from '../lib/cloud.js'
import {
  defaultCloudStatusPath,
  readCloudControl,
  readCloudStatus,
  writeCloudControl,
  writeCloudStatus,
} from '../lib/cloud-control.js'
import { LanControl } from '../lib/lan.js'
import {
  channelsForUiid,
  loadRegistry,
  mergeCloudDevice,
  saveRegistry,
  UIID_CHANNELS,
} from '../lib/registry.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const tmp = () => mkdtempSync(join(tmpdir(), 'reach-io-'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

describe('registry atomic write and corrupt-file fallback', () => {
  it('saveRegistry replaces the file atomically (new inode), private mode, no temp leftovers', () => {
    const dir = tmp()
    const path = join(dir, 'registry.json')
    saveRegistry(path, [{ deviceId: 'a' }])
    const before = statSync(path).ino
    saveRegistry(path, [{ deviceId: 'a' }, { deviceId: 'b' }])
    const after = statSync(path)
    assert.notEqual(after.ino, before, 'rename over the target gives a new inode; an in-place write keeps it')
    assert.equal(after.mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(dir), ['registry.json'])
    assert.equal(loadRegistry(path).length, 2)
  })

  it('loadRegistry moves a corrupt file aside and returns [] instead of throwing', () => {
    const dir = tmp()
    const path = join(dir, 'registry.json')
    writeFileSync(path, '{"devices": [{"deviceId": "a"')
    assert.deepEqual(loadRegistry(path), [])
    assert.equal(existsSync(path), false)
    const aside = readdirSync(dir).filter((name) => name.startsWith('registry.json.corrupt-'))
    assert.equal(aside.length, 1)
    assert.equal(readFileSync(join(dir, aside[0]), 'utf8'), '{"devices": [{"deviceId": "a"')
  })

  it('loadRegistry still returns [] for a missing file', () => {
    assert.deepEqual(loadRegistry(join(tmp(), 'nope.json')), [])
  })
})

describe('uiid channel table', () => {
  const four = [0, 1, 2, 3].map((outlet) => ({ switch: 'off', outlet }))

  it('a new 3-gang device (uiid 140) gets 3 channels even though the cloud lists 4 switches', () => {
    const merged = mergeCloudDevice(
      { deviceId: 'g3', name: 'Three', channels: 1, names: {}, outlets: [] },
      { deviceid: 'g3', extra: { uiid: 140 }, params: { switches: four } },
    )
    assert.equal(merged.channels, 3)
  })

  it('a new 1-gang device (uiid 1) stays 1 channel when the cloud lists 4 switches', () => {
    const merged = mergeCloudDevice(
      { deviceId: 'g1', name: 'One', names: {}, outlets: [] },
      { deviceid: 'g1', extra: { uiid: 1 }, params: { switches: four } },
    )
    assert.equal(merged.channels, 1)
  })

  it('an existing cached 4-channel device is never changed, whatever the table or the cloud says', () => {
    const merged = mergeCloudDevice(
      { deviceId: 'c4', name: 'Cached', uiid: 140, channels: 4, names: {}, outlets: [] },
      { deviceid: 'c4', extra: { uiid: 140 }, params: { switches: four.slice(0, 2) } },
    )
    assert.equal(merged.channels, 4)
  })

  it('an unknown uiid falls back to the cloud switches length', () => {
    assert.equal(channelsForUiid(987654), null)
    const merged = mergeCloudDevice(
      { deviceId: 'u', name: 'Unknown', names: {}, outlets: [] },
      { deviceid: 'u', extra: { uiid: 987654 }, params: { switches: four.slice(0, 2) } },
    )
    assert.equal(merged.channels, 2)
  })

  it('the table is the reference table and non-multi kinds count as one accessory', () => {
    assert.equal(UIID_CHANNELS[126], 2)
    assert.equal(UIID_CHANNELS[212], 4)
    assert.equal(channelsForUiid(77), 1, 'single socket using the 4-channel data structure')
  })
})

describe('LanControl mDNS errors', () => {
  it('logs mdns error and warning events instead of throwing (EADDRINUSE / EACCES)', async () => {
    const mdns = Object.assign(new EventEmitter(), { query() {}, destroy() {} })
    const logs = []
    const lan = new LanControl({ log: (line) => logs.push(line) })
    await lan.startMonitor(() => mdns)
    assert.doesNotThrow(() => mdns.emit('error', Object.assign(new Error('bind EADDRINUSE'), { code: 'EADDRINUSE' })))
    assert.doesNotThrow(() => mdns.emit('warning', new Error('odd packet')))
    assert.equal(logs.some((line) => /EADDRINUSE/.test(line)), true)
    assert.equal(logs.some((line) => /odd packet/.test(line)), true)
    lan.close()
  })
})

describe('LanControl merged commands and abort', () => {
  function multiLan(postJson, extra = {}) {
    const lan = new LanControl({ timeoutMs: 400, postJson, ...extra })
    lan.remember({ deviceId: 'm4', name: 'Four', uiid: 140, ip: '10.0.0.9', lanKey: 'key', channels: 4, outlets: [] })
    return lan
  }

  it('aborts the merged request only after ALL callers aborted', async () => {
    let seen
    const lan = multiLan((_ip, _path, _body, _ms, signal) => new Promise((_, reject) => {
      seen = signal
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })), { once: true })
    }))
    const a = new AbortController()
    const b = new AbortController()
    const first = lan.sendSwitch('m4', 0, true, undefined, { signal: a.signal })
    const second = lan.sendSwitch('m4', 1, true, undefined, { signal: b.signal })
    first.catch(() => {})
    second.catch(() => {})
    await sleep(90)
    assert.ok(seen, 'merged request started')
    a.abort()
    await sleep(10)
    assert.equal(seen.aborted, false, 'one caller still waits for the merged request')
    b.abort()
    await sleep(10)
    assert.equal(seen.aborted, true)
    await assert.rejects(second, (error) => error.code === 'ABORT_ERR')
  })

  it('a caller whose signal aborted before the merge window closes is left out of the payload', async () => {
    const bodies = []
    const lan = multiLan(async (_ip, _path, body) => { bodies.push(body); return { error: 0 } })
    const a = new AbortController()
    const first = lan.sendSwitch('m4', 0, true, undefined, { signal: a.signal })
    first.catch(() => {})
    const second = lan.sendSwitch('m4', 2, true, undefined, { signal: new AbortController().signal })
    a.abort()
    await second
    assert.equal(bodies.length, 1)
  })

  it('aborts the in-flight http request when the deadline passes', async () => {
    let seen
    const lan = multiLan((_ip, _path, _body, _ms, signal) => new Promise(() => { seen = signal }), { timeoutMs: 60 })
    await assert.rejects(lan.sendSwitch('m4', 0, true, undefined, { signal: new AbortController().signal }), /timeout/)
    assert.equal(seen.aborted, true, 'timed out request must be genuinely aborted, not left running')
  })

  it('stops connection-reset retries once aborted', async () => {
    let calls = 0
    const controller = new AbortController()
    const lan = multiLan(async () => {
      calls += 1
      controller.abort()
      throw Object.assign(new Error('reset'), { code: 'ECONNRESET' })
    })
    await assert.rejects(lan.sendSwitch('m4', 0, true, undefined, { signal: controller.signal }))
    assert.equal(calls, 1)
  })

  it('bounds all connection-reset retries by timeoutMs', async () => {
    let calls = 0
    const lan = multiLan(async () => {
      calls += 1
      throw Object.assign(new Error('reset'), { code: 'ECONNRESET' })
    }, { timeoutMs: 100 })
    const started = Date.now()
    await assert.rejects(lan.sendSwitch('m4', 0, true), /reset|timeout/)
    assert.ok(calls <= 3)
    assert.ok(Date.now() - started < 300)
  })
})

// A WebSocket double: opens on the next microtask, answers userOnline, and
// answers ping with pong only when `respond` is true.
function makeSocketClass(state) {
  return class FakeWS {
    constructor() {
      state.sockets.push(this)
      state.upAtConstruct = state.cloud?.up
      this.readyState = 1
      this.listeners = new Map()
      queueMicrotask(() => (state.failOpen ? this.emit('error') : this.emit('open')))
    }

    addEventListener(name, fn) {
      if (!this.listeners.has(name)) this.listeners.set(name, [])
      this.listeners.get(name).push(fn)
    }

    emit(name, data) {
      for (const fn of this.listeners.get(name) || []) fn(data)
    }

    send(raw) {
      if (raw === 'ping') {
        state.pings += 1
        if (state.respond) queueMicrotask(() => this.emit('message', { data: 'pong' }))
        return
      }
      const message = JSON.parse(raw)
      if (message.action === 'userOnline') {
        queueMicrotask(() => this.emit('message', { data: JSON.stringify({ error: 0, sequence: message.sequence, config: { hbInterval: 3 } }) }))
      }
    }

    close() {
      state.closed += 1
      this.readyState = 3
      this.emit('close')
    }
  }
}

function makeCloud(state, extra = {}) {
  state.sockets = []
  state.pings = 0
  state.closed = 0
  state.logins = 0
  const fetch = async (url) => {
    if (url.includes('/v2/user/login')) {
      state.logins += 1
      if (state.loginDelay) await sleep(state.loginDelay)
      return { json: async () => ({ error: 0, data: { at: 't', user: { apikey: 'k' } } }) }
    }
    if (url.includes('/v2/family')) return { json: async () => ({ error: 0, data: { familyList: [{ id: 'f' }] } }) }
    if (url.includes('/v2/device/thing')) return { json: async () => ({ error: 0, data: { thingList: [] } }) }
    if (url.includes('/dispatch/app')) return { json: async () => ({ domain: 'ws.example' }) }
    throw new Error(`unexpected ${url}`)
  }
  state.cloud = new CloudLink({
    username: 'u@example.com',
    password: 'p',
    fetch,
    WebSocket: makeSocketClass(state),
    log: () => {},
    ...extra,
  })
  return state.cloud
}

// Advance mocked time in 1 s steps, letting queued microtasks (pongs, reconnects) run between steps.
async function advance(ms) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
    mock.timers.tick(1000)
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
  }
}

describe('CloudLink connect, liveness and up flag', () => {
  it('runs connect() once when called concurrently', async () => {
    const state = { respond: true, loginDelay: 20 }
    const cloud = makeCloud(state)
    const [a, b, c] = await Promise.all([cloud.connect(), cloud.connect(), cloud.connect()])
    assert.deepEqual([a, b, c], [true, true, true])
    assert.equal(state.logins, 1)
    assert.equal(state.sockets.length, 1)
    await cloud.stop()
  })

  it('does not report up before the socket is open and online', async () => {
    const state = { respond: true, loginDelay: 0 }
    const cloud = makeCloud(state)
    const ok = await cloud.connect()
    assert.equal(state.upAtConstruct, false, 'login success alone must not set up')
    assert.equal(ok, true)
    assert.equal(cloud.up, true)
    await cloud.stop()

    const failing = { failOpen: true }
    const broken = makeCloud(failing)
    await assert.rejects(broken.connect())
    assert.equal(broken.up, false)
    assert.equal(broken.attempt, 0, 'attempt is only reset after a full success')
    await broken.stop()
  })

  it('a heartbeat-answering socket stays up; a silent one is terminated and reconnected', async () => {
    mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
    try {
      // hbInterval 3 -> heartbeat 10 s -> watchdog limit 20 s
      const alive = { respond: true }
      const healthy = makeCloud(alive)
      assert.equal(await healthy.connect(), true)
      await advance(60000)
      assert.equal(healthy.up, true)
      assert.ok(alive.pings >= 5)
      assert.equal(alive.closed, 0)
      await healthy.stop()

      const dead = { respond: false }
      const silent = makeCloud(dead)
      assert.equal(await silent.connect(), true)
      assert.equal(dead.logins, 1)
      await advance(25000)
      assert.equal(silent.up, false, 'silent socket must be marked down')
      assert.equal(dead.closed, 1, 'and closed')
      assert.match(silent.lastReason, /silent/)
      await advance(35000)
      assert.equal(dead.logins, 2, 'normal reconnect ran')
      await silent.stop()
    } finally {
      mock.timers.reset()
    }
  })
})

describe('cloud status file', () => {
  it('writes and reads the normalized runtime atomically in its own file', () => {
    const dir = tmp()
    const path = defaultCloudStatusPath(dir)
    assert.equal(path, join(dir, 'ewelink-reach', 'cloud-status.json'))
    assert.equal(readCloudStatus(path), null)
    const written = writeCloudStatus(path, { cloudUp: true, paused: false, autoReconnect: false, lastReason: 'x', extra: 'ignored' })
    assert.equal(written.cloudUp, true)
    assert.equal(written.autoReconnect, false)
    assert.equal(written.hasCredentials, true)
    assert.ok(written.updatedAt > 0)
    assert.deepEqual(readCloudStatus(path), written)
    assert.deepEqual(readdirSync(dirname(path)), ['cloud-status.json'])
    writeFileSync(path, '{broken')
    assert.equal(readCloudStatus(path), null)
  })

  it('does not touch cloud-control.json, so a concurrent UI write cannot be lost', () => {
    const dir = tmp()
    const control = join(dir, 'ewelink-reach', 'cloud-control.json')
    writeCloudControl(control, { paused: true, pausedAt: 5, updatedAt: 5 })
    writeCloudStatus(defaultCloudStatusPath(dir), { cloudUp: true })
    const after = readCloudControl(control)
    assert.equal(after.paused, true)
    assert.equal(after.runtime, null)
  })

  it('the Homebridge UI server reports runtime from cloud-status.json, falling back to the old runtime field', async () => {
    const dir = tmp()
    const control = join(dir, 'ewelink-reach', 'cloud-control.json')
    writeCloudControl(control, { runtime: { cloudUp: false, lastReason: 'legacy' } })
    const child = fork(join(root, 'homebridge-ui', 'server.js'), [], {
      env: { ...process.env, HOMEBRIDGE_STORAGE_PATH: dir },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    const ask = (requestId, body) => new Promise((resolve) => {
      const onMessage = (message) => {
        if (message.action === 'response' && message.payload.requestId === requestId) {
          child.off('message', onMessage)
          resolve(message.payload)
        }
      }
      child.on('message', onMessage)
      child.send({ action: 'request', requestId, path: '/cloud-control', body })
    })
    try {
      await new Promise((resolve) => child.once('message', resolve)) // ready
      const legacy = await ask(1, { action: 'set-auto-reconnect', enabled: true })
      assert.equal(legacy.success, true)
      assert.equal(legacy.data.cloudUp, false)
      assert.equal(legacy.data.lastReason, 'legacy')

      writeCloudStatus(defaultCloudStatusPath(dir), { cloudUp: true, lastReason: 'live' })
      const live = await ask(2, { action: 'set-auto-reconnect', enabled: true })
      assert.equal(live.data.cloudUp, true)
      assert.equal(live.data.lastReason, 'live')
    } finally {
      child.kill()
    }
  })
})
