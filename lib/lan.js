import http from 'node:http'
import net from 'node:net'
import { networkInterfaces } from 'node:os'

import { openSeal, seal } from './crypto.js'
import { isSensorOnlyKind, kindOf } from './kinds.js'
import { verifyCapability } from './license.js'

const MERGE_MS = 40
const MDNS_REFRESH_MS = 5 * 60 * 1000
const REPROBE_COOLDOWN_MS = 60 * 1000
const REPROBE_SWEEP_COOLDOWN_MS = 10 * 60 * 1000

function abortError() {
  return Object.assign(new Error('aborted'), { code: 'ABORT_ERR', name: 'AbortError' })
}

// Signal that aborts only once every given signal has aborted.
function abortWhenAllAborted(signals) {
  const controller = new AbortController()
  const pending = new Set()
  const detach = []
  const onAbort = (signal) => () => {
    pending.delete(signal)
    if (pending.size === 0) controller.abort()
  }
  for (const signal of signals) {
    if (signal.aborted) continue
    pending.add(signal)
    const handler = onAbort(signal)
    signal.addEventListener('abort', handler, { once: true })
    detach.push(() => signal.removeEventListener('abort', handler))
  }
  if (pending.size === 0) controller.abort()
  return { signal: controller.signal, dispose: () => detach.forEach((fn) => fn()) }
}

export function ipv4Subnets() {
  const prefixes = []
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      const v4 = entry.family === 'IPv4' || entry.family === 4
      if (!v4 || entry.internal) continue
      const parts = entry.address.split('.')
      if (parts.length !== 4) continue
      if (parts[0] !== '192' && parts[0] !== '10' && parts[0] !== '172') continue
      prefixes.push(`${parts.slice(0, 3).join('.')}.`)
    }
  }
  return [...new Set(prefixes)].slice(0, 2)
}

function portOpen(ip, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port: 8081 })
    let settled = false
    const finish = (open) => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      if (open) {
        // Send graceful TCP FIN rather than bare RST so BL602/LwIP HTTP stacks
        // cleanly release socket descriptors without watchdog-hanging.
        try { socket.end() } catch { /* ignore */ }
        setTimeout(() => {
          try { socket.destroy() } catch { /* ignore */ }
        }, 80).unref?.()
      } else {
        socket.destroy()
      }
      resolve(open)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function postJson(ip, path, body, timeoutMs, signal = null) {
  if (signal?.aborted) return Promise.reject(abortError())
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    let settled = false
    let onAbort = null
    const cleanup = () => {
      if (onAbort && signal) {
        signal.removeEventListener?.('abort', onAbort)
        onAbort = null
      }
    }
    const done = (fn, val) => {
      if (settled) return
      settled = true
      cleanup()
      fn(val)
    }
    const request = http.request({
      host: ip,
      port: 8081,
      path,
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
      timeout: timeoutMs,
    }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          done(resolve, JSON.parse(text))
        } catch {
          done(reject, new Error(`bad json from ${ip}`))
        }
      })
    })
    if (signal) {
      onAbort = () => {
        request.destroy()
        done(reject, abortError())
      }
      signal.addEventListener?.('abort', onAbort, { once: true })
    }
    request.on('timeout', () => {
      request.destroy()
      done(reject, Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))
    })
    request.on('error', (err) => done(reject, err))
    request.end(payload)
  })
}

function uiidFromDiyType(diyType) {
  const t = String(diyType || '').toLowerCase()
  if (t === 'strip') return 4
  if (t === 'light' || t === 'dimmable') return 36
  if (t === 'fan_light') return 34
  return 1
}

export class LanControl {
  constructor(options = {}) {
    this.log = options.log || (() => {})
    this.timeoutMs = options.timeoutMs || 2200
    this.requireCapability = options.requireCapability === true
    this.discoverDiy = options.discoverDiy !== false
    this.devices = new Map()
    this.queues = new Map()
    this.batches = new Map()
    this.onUpdate = options.onUpdate || (() => {})
    this.onDiyDevice = options.onDiyDevice || null
    this.onSample = options.onSample || null
    this.mdns = null
    this.queryTimer = null
    this.sweptAt = 0
    this.lastSeq = 0
    this.reprobedAt = new Map()
    this.reprobeSweptAt = new Map()
    this.sweeping = false
    this.postJson = options.postJson || postJson
    this.probePort = options.probePort || portOpen
  }

  // Must remain a 13-digit millisecond integer string: BL602/MINIR4 embedded
  // HTTP handlers reject >13-digit sequence strings with HTTP 500.
  nextSequence() {
    const now = Date.now()
    this.lastSeq = now > this.lastSeq ? now : this.lastSeq + 1
    return String(this.lastSeq)
  }

  remember(device) {
    const current = this.devices.get(device.deviceId) || {}
    this.devices.set(device.deviceId, {
      ...current,
      ...device,
      diy: Boolean(device.diy ?? current.diy),
      ip: device.ip || current.ip || null,
      outlets: device.outlets?.length ? [...device.outlets] : (current.outlets || []),
    })
  }

  forget(deviceId) {
    this.devices.delete(deviceId)
    this.queues.delete(deviceId)
    this.batches.delete(deviceId)
    this.reprobedAt.delete(deviceId)
    this.reprobeSweptAt.delete(deviceId)
  }

  async sendSwitch(deviceId, outlet, on, capability, options = {}) {
    if (this.requireCapability && !verifyCapability(capability, deviceId)) {
      throw new Error('unauthorized capability')
    }
    const signal = options?.signal || null
    if (signal?.aborted) throw abortError()
    const device = this.devices.get(deviceId)
    if (!device) throw new Error('unknown device')
    const value = on ? 'on' : 'off'
    const kind = kindOf(device.uiid, device)
    if (isSensorOnlyKind(kind)) throw new Error('sensor has no switch')
    if (kind === 'dimmer') {
      return this.enqueue(deviceId, () => this.request(deviceId, 'dimmable', {
        switch: value,
        ...(typeof device.brightness === 'number' && on ? { brightness: device.brightness } : {}),
      }, 0, signal))
    }
    if (kind === 'single' || kind === 'thermostat' || kind === 'light_cct' || kind === 'light_rgb') {
      return this.enqueue(deviceId, () => this.request(deviceId, 'switch', { switch: value }, 0, signal))
    }

    const batch = this.batches.get(deviceId)
    if (batch) {
      batch.outlets.set(outlet, value)
      batch.signals.set(outlet, signal)
      return batch.result
    }
    const outlets = new Map([[outlet, value]])
    const signals = new Map([[outlet, signal]])
    const created = { outlets, signals }
    this.batches.set(deviceId, created)
    created.result = this.enqueue(deviceId, async () => {
      await delay(MERGE_MS)
      this.batches.delete(deviceId)
      const activeOutlets = new Map()
      const activeSignals = new Set()
      let uncancelable = false
      for (const [outIdx, state] of outlets.entries()) {
        const sig = signals.get(outIdx)
        if (!sig?.aborted) {
          activeOutlets.set(outIdx, state)
          if (sig) activeSignals.add(sig)
          else uncancelable = true
        }
      }
      if (activeOutlets.size === 0) throw abortError()
      const combined = uncancelable ? null : abortWhenAllAborted([...activeSignals])
      const live = this.devices.get(deviceId)
      try {
        return await this.request(deviceId, 'switches', {
          switches: switchesPayload(live, activeOutlets),
        }, 0, combined?.signal || null)
      } finally {
        combined?.dispose()
      }
    })
    return created.result
  }

  async sendAll(deviceId, on, capability, options = {}) {
    if (this.requireCapability && !verifyCapability(capability, deviceId)) {
      throw new Error('unauthorized capability')
    }
    const signal = options?.signal || null
    if (signal?.aborted) throw abortError()
    const device = this.devices.get(deviceId)
    if (!device) throw new Error('unknown device')
    const value = on ? 'on' : 'off'
    const count = Math.max(device.channels || 1, 1)
    const outlets = new Map()
    for (let index = 0; index < count; index += 1) outlets.set(index, value)
    return this.enqueue(deviceId, () => this.request(deviceId, 'switches', {
      switches: [...outlets].map(([outlet, state]) => ({ switch: state, outlet })),
    }, 0, signal))
  }

  // Send extended LAN endpoint payloads (dimmable, pulse, switches for iFan speeds, motor/cover).
  async sendParams(deviceId, suffix, params, capability, options = {}) {
    if (this.requireCapability && !verifyCapability(capability, deviceId)) {
      throw new Error('unauthorized capability')
    }
    const signal = options?.signal || null
    if (signal?.aborted) throw abortError()
    const device = this.devices.get(deviceId)
    if (!device) throw new Error('unknown device')
    return this.enqueue(deviceId, () => this.request(deviceId, suffix, params, 0, signal))
  }

  enqueue(deviceId, task) {
    const previous = this.queues.get(deviceId) || Promise.resolve()
    const result = previous.then(task, task)
    this.queues.set(deviceId, result.catch(() => {}))
    return result
  }

  buildRequestBody(live, deviceId, params) {
    if (live.lanKey) {
      const sealed = seal(live.lanKey, params)
      return {
        ...sealed,
        deviceid: deviceId,
        encrypt: true,
        selfApikey: '123',
        sequence: this.nextSequence(),
      }
    }
    if (live.diy) {
      return {
        deviceid: deviceId,
        data: params,
        selfApikey: '123',
        sequence: this.nextSequence(),
      }
    }
    throw new Error(`${live?.name || deviceId} has no LAN encryption key`)
  }

  async request(deviceId, suffix, params, attempt = 0, signal = null, deadline = null) {
    if (signal?.aborted) throw abortError()
    const live = this.devices.get(deviceId)
    if (!live?.ip || (!live.lanKey && !live.diy)) {
      throw new Error(`${live?.name || deviceId} has no LAN address`)
    }
    const limit = deadline ?? Date.now() + this.timeoutMs
    const remaining = limit - Date.now()
    if (remaining <= 0) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
    const reqBody = this.buildRequestBody(live, deviceId, params)
    const attemptAbort = new AbortController()
    const relayAbort = () => attemptAbort.abort()
    signal?.addEventListener?.('abort', relayAbort, { once: true })
    const startedAt = Date.now()
    let body
    try {
      body = await withTimeout(
        Promise.resolve().then(() => this.postJson(live.ip, `/zeroconf/${suffix}`, reqBody, remaining, attemptAbort.signal)),
        remaining,
        () => attemptAbort.abort(),
      )
    } catch (error) {
      if (signal?.aborted || error?.code === 'ABORT_ERR') throw error
      if (error.code === 'ECONNRESET' && attempt < 2) {
        const wait = 80 * (attempt + 1)
        if (limit - Date.now() <= wait) throw error
        await delay(wait)
        if (signal?.aborted) throw abortError()
        return this.request(deviceId, suffix, params, attempt + 1, signal, limit)
      }
      this.onSample?.(deviceId, { ok: false, latencyMs: Date.now() - startedAt })
      throw error
    } finally {
      signal?.removeEventListener?.('abort', relayAbort)
    }
    if (!body || body.error !== 0) {
      this.onSample?.(deviceId, { ok: false, latencyMs: Date.now() - startedAt })
      throw new Error(`${live.name} LAN error ${body?.error ?? 'empty'}`)
    }
    this.onSample?.(deviceId, { ok: true, latencyMs: Date.now() - startedAt })
    if (params.switches) {
      for (const entry of params.switches) live.outlets[entry.outlet] = entry.switch
    } else if (params.switch) {
      live.outlets[0] = params.switch
    }
    return true
  }

  hasAddress(deviceId) {
    return Boolean(this.devices.get(deviceId)?.ip)
  }

  async probeReachable(deviceId, timeoutMs = 650) {
    const live = this.devices.get(deviceId)
    if (!live?.ip) return false
    const startedAt = Date.now()
    try {
      const ok = Boolean(await this.probePort(live.ip, timeoutMs))
      this.onSample?.(deviceId, { ok, latencyMs: Date.now() - startedAt })
      return ok
    } catch {
      this.onSample?.(deviceId, { ok: false, latencyMs: Date.now() - startedAt })
      return false
    }
  }

  // Safe read-only LAN ping for UI diagnostics (never mutates relay state).
  async pingDevice(deviceId, timeoutMs = 900) {
    const live = this.devices.get(deviceId)
    if (!live?.ip) return { ok: false, ip: null, latencyMs: null, reason: 'no_ip' }
    const startedAt = Date.now()
    try {
      const ok = Boolean(await this.probePort(live.ip, timeoutMs))
      const latencyMs = Date.now() - startedAt
      this.onSample?.(deviceId, { ok, latencyMs })
      return { ok, ip: live.ip, latencyMs, reason: ok ? null : 'unreachable' }
    } catch (err) {
      const latencyMs = Date.now() - startedAt
      this.onSample?.(deviceId, { ok: false, latencyMs })
      return { ok: false, ip: live.ip, latencyMs, reason: err?.message || 'error' }
    }
  }

  reprobeDevice(deviceId, options = {}) {
    const now = Date.now()
    const last = this.reprobedAt.get(deviceId) || 0
    if (now - last < REPROBE_COOLDOWN_MS) return
    this.reprobedAt.set(deviceId, now)
    this.queryDevice(deviceId)
    this.query()

    const live = this.devices.get(deviceId)
    const shouldSweep = !live?.ip || options.allowSubnetSweep === true
    if (!shouldSweep) return

    const lastSwept = this.reprobeSweptAt.get(deviceId) || 0
    if (live?.ip && now - lastSwept < REPROBE_SWEEP_COOLDOWN_MS) return
    this.reprobeSweptAt.set(deviceId, now)
    void this.sweepMissing({ targetDeviceId: deviceId, force: true }).catch(() => {})
  }

  async sweepMissing(options = {}) {
    const { force = false, targetDeviceId = null } = options
    if (this.sweeping) return
    if (!force && Date.now() - this.sweptAt < 120000) return
    this.sweeping = true
    this.sweptAt = Date.now()
    try {
      const targets = [...this.devices.values()].filter((device) => {
        if ((!device.lanKey && !device.diy) || isSensorOnlyKind(kindOf(device.uiid, device))) return false
        if (targetDeviceId) return device.deviceId === targetDeviceId
        return !device.ip
      })
      if (targets.length === 0) return

      for (const device of targets) this.queryDevice(device.deviceId)
      await delay(250)

      const remaining = []
      for (const device of targets) {
        if (!device.ip) {
          remaining.push(device)
        } else if (targetDeviceId && !(await this.probeReachable(device.deviceId, 500))) {
          remaining.push(device)
        }
      }
      if (remaining.length === 0) return

      const known = new Set(
        [...this.devices.values()]
          .filter((device) => device.ip)
          .map((device) => device.ip),
      )
      const hosts = []
      for (const prefix of ipv4Subnets()) {
        for (let octet = 1; octet <= 254; octet += 1) {
          const candidate = `${prefix}${octet}`
          if (!known.has(candidate)) hosts.push(candidate)
        }
      }
      const open = []
      for (let index = 0; index < hosts.length; index += 24) {
        const slice = hosts.slice(index, index + 24)
        const found = await Promise.all(slice.map(async (ip) => (await this.probePort(ip, 450)) ? ip : null))
        open.push(...found.filter(Boolean))
      }
      for (const ip of open) {
        for (const device of remaining) {
          if (!targetDeviceId && device.ip) continue
          if (await this.identify(device, ip)) {
            if (device.ip !== ip) {
              device.ip = ip
              this.log(`${device.name} discovered on LAN at ${ip}`)
              this.onUpdate(device.deviceId, { ip }, { transport: 'lan_discovery', senderIp: ip })
            }
            break
          }
        }
      }
    } finally {
      this.sweeping = false
    }
  }

  async identify(device, ip) {
    try {
      const reqBody = this.buildRequestBody(device, device.deviceId, {})
      const body = await this.postJson(ip, '/zeroconf/info', reqBody, 800)
      return body?.error === 0 && (body.deviceid === device.deviceId || body.data?.deviceid === device.deviceId)
    } catch {
      return false
    }
  }

  async startMonitor(createMdns) {
    if (this.mdns) return
    if (createMdns) {
      this.mdns = createMdns()
    } else {
      const module = await import('multicast-dns')
      this.mdns = module.default()
    }
    this.mdns.on('error', (error) => {
      this.log(`LAN mDNS error (LAN control via pinned IPs stays up): ${error?.message || error}`)
    })
    this.mdns.on('warning', (error) => {
      if (error?.syscall === 'addMembership' && error?.code === 'EADDRINUSE') return
      this.log(`LAN mDNS warning: ${error?.message || error}`)
    })
    this.mdns.on('response', (packet, rinfo) => {
      try {
        this.consume(packet, rinfo)
      } catch (error) {
        this.log(`LAN packet skipped: ${error.message}`)
      }
    })
    this.query()
    this.bootQueryTimer = setTimeout(() => this.queryAllKnown(), 1500)
    this.bootQueryTimer.unref?.()
    this.queryTimer = setInterval(() => {
      this.query()
      this.queryAllKnown()
    }, MDNS_REFRESH_MS)
    this.queryTimer.unref?.()
  }

  query() {
    try {
      this.mdns?.query('_ewelink._tcp.local', 'PTR')
    } catch {
      // multicast socket unavailable
    }
  }

  queryDevice(deviceId) {
    if (!deviceId || !this.mdns) return
    try {
      this.mdns.query({
        questions: [
          { name: `eWeLink_${deviceId}._ewelink._tcp.local`, type: 'TXT' },
          { name: `eWeLink_${deviceId}._ewelink._tcp.local`, type: 'SRV' },
          { name: `eWeLink_${deviceId}.local`, type: 'A' },
        ],
      })
    } catch {
      // ignore if test mock mdns only accepts (name, type)
    }
  }

  queryAllKnown() {
    for (const device of this.devices.values()) {
      if ((device.lanKey || device.diy) && !isSensorOnlyKind(kindOf(device.uiid, device))) {
        this.queryDevice(device.deviceId)
      }
    }
  }

  consume(packet, rinfo) {
    const records = [
      ...(packet.answers || []),
      ...(packet.additionals || []),
    ]
    const addresses = new Map()
    const srvTargets = new Map()
    for (const record of records) {
      if (record.type === 'A' && typeof record.data === 'string' && isIpv4(record.data)) {
        addresses.set(record.name, record.data)
      } else if (record.type === 'SRV' && record.data?.target) {
        srvTargets.set(record.name, record.data.target)
      }
    }
    const senderIp = packetAddress(packet, rinfo)
    for (const record of records) {
      if (record.type === 'SRV' || record.type === 'A') {
        const devId = idFromName(record.name)
        const dev = devId && this.devices.get(devId)
        const resolvedIp = addresses.get(record.name)
          || addresses.get(srvTargets.get(record.name))
          || senderIp
        if (dev && resolvedIp && resolvedIp !== dev.ip) {
          dev.ip = resolvedIp
          this.onUpdate(devId, { ip: resolvedIp }, { transport: 'lan', senderIp: resolvedIp })
        }
      }
      if (record.type !== 'TXT') continue
      const fields = txtFields(record.data)
      const deviceId = fields.id || idFromName(record.name)
      if (!deviceId) continue
      const ip = addresses.get(record.name)
        || addresses.get(srvTargets.get(record.name))
        || addresses.get(`eWeLink_${deviceId}.local`)
        || senderIp

      const isEncrypted = fields.encrypt === 'true' || Boolean(fields.iv)
      let device = this.devices.get(deviceId)

      // Sonoff DIY Mode: unencrypted plaintext JSON broadcast over mDNS (zero cloud account needed).
      if (!isEncrypted && fields.data1) {
        const rawJson = fields.data1 + (fields.data2 || '') + (fields.data3 || '') + (fields.data4 || '')
        let diyParams = null
        try {
          diyParams = JSON.parse(rawJson)
        } catch {
          continue
        }
        if (!device && this.discoverDiy) {
          const uiid = uiidFromDiyType(fields.type)
          const channels = uiid === 4 ? (Array.isArray(diyParams?.switches) ? diyParams.switches.length : 4) : 1
          device = {
            deviceId,
            name: `Sonoff DIY ${String(deviceId).slice(-4)}`,
            uiid,
            model: `DIY (${fields.type || 'plug'})`,
            diy: true,
            ip: ip || null,
            lanKey: null,
            channels,
            names: {},
            outlets: [],
          }
          this.remember(device)
          device = this.devices.get(deviceId)
          this.onDiyDevice?.(device, diyParams)
        }
        if (!device) continue
        device.diy = true
        if (ip && ip !== device.ip) {
          device.ip = ip
          this.onUpdate(deviceId, { ip }, { transport: 'lan', senderIp: ip })
        }
        const seqKey = String(fields.seq || rawJson)
        if (device.lastDiySeq === seqKey) continue
        device.lastDiySeq = seqKey
        if (ip) diyParams.ip = ip
        this.onUpdate(deviceId, diyParams, { transport: 'lan', diy: true, senderIp: ip || senderIp || device.ip || null })
        continue
      }

      if (!device?.lanKey) continue
      if (ip && ip !== device.ip) {
        device.ip = ip
        this.onUpdate(deviceId, { ip }, { transport: 'lan', senderIp: ip })
      }
      if (!fields.iv || !fields.data1 || device.lastIv === fields.iv) continue
      device.lastIv = fields.iv
      const params = openSeal(
        device.lanKey,
        fields.data1 + (fields.data2 || '') + (fields.data3 || '') + (fields.data4 || ''),
        fields.iv,
      )
      if (ip) params.ip = ip
      this.onUpdate(deviceId, params, { transport: 'lan', senderIp: ip || senderIp || device.ip || null })
    }
  }

  close() {
    clearTimeout(this.bootQueryTimer)
    this.bootQueryTimer = null
    clearInterval(this.queryTimer)
    this.queryTimer = null
    this.mdns?.destroy()
    this.mdns = null
  }
}

// Emit ONLY the explicitly commanded outlet(s). Never pad /zeroconf/switches
// with cached state for untouched channels.
export function switchesPayload(_device, updates) {
  return [...updates].map(([outlet, state]) => ({ switch: state, outlet }))
}

function txtFields(data) {
  const parts = Array.isArray(data) ? data : [data]
  const fields = {}
  for (const part of parts) {
    const text = Buffer.isBuffer(part) ? part.toString('utf8') : String(part)
    const split = text.indexOf('=')
    if (split === -1) continue
    fields[text.slice(0, split)] = text.slice(split + 1)
  }
  return fields
}

function idFromName(name = '') {
  const match = String(name).match(/eWeLink_([^.]+)/)
  return match ? match[1] : null
}

function isIpv4(ip) {
  return typeof ip === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)
}

function packetAddress(packet, rinfo) {
  if (isIpv4(packet?.address)) return packet.address
  if (isIpv4(rinfo?.address)) return rinfo.address
  return null
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function withTimeout(promise, ms, onTimeout = null) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.()
      reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))
    }, ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
