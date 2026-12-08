import http from 'node:http'
import net from 'node:net'
import { networkInterfaces } from 'node:os'

import { openSeal, seal } from './crypto.js'
import { kindOf } from './kinds.js'
import { verifyCapability } from './license.js'

const MERGE_MS = 40
const MDNS_REFRESH_MS = 5 * 60 * 1000
const REPROBE_COOLDOWN_MS = 60 * 1000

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
    const finish = (open) => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function postJson(ip, path, body, timeoutMs) {
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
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
          resolve(JSON.parse(text))
        } catch {
          reject(new Error(`bad json from ${ip}`))
        }
      })
    })
    request.on('timeout', () => {
      request.destroy()
      reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))
    })
    request.on('error', reject)
    request.end(payload)
  })
}

export class LanControl {
  constructor(options = {}) {
    this.log = options.log || (() => {})
    this.timeoutMs = options.timeoutMs || 2200
    this.requireCapability = options.requireCapability === true
    this.devices = new Map()
    this.queues = new Map()
    this.batches = new Map()
    this.onUpdate = options.onUpdate || (() => {})
    this.mdns = null
    this.queryTimer = null
    this.sweptAt = 0
    this.lastSeq = 0
    this.reprobedAt = new Map()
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
      ip: device.ip || current.ip || null,
      outlets: device.outlets?.length ? [...device.outlets] : (current.outlets || []),
    })
  }

  async sendSwitch(deviceId, outlet, on, capability) {
    if (this.requireCapability && !verifyCapability(capability, deviceId)) {
      throw new Error('unauthorized capability')
    }
    const device = this.devices.get(deviceId)
    if (!device) throw new Error('unknown device')
    const value = on ? 'on' : 'off'
    const kind = kindOf(device.uiid)
    if (kind === 'motion') throw new Error('sensor has no switch')
    if (kind === 'single') {
      return this.enqueue(deviceId, () => this.request(deviceId, 'switch', { switch: value }))
    }

    const batch = this.batches.get(deviceId)
    if (batch) {
      batch.outlets.set(outlet, value)
      return batch.result
    }
    const outlets = new Map([[outlet, value]])
    const created = { outlets }
    this.batches.set(deviceId, created)
    created.result = this.enqueue(deviceId, async () => {
      await delay(MERGE_MS)
      this.batches.delete(deviceId)
      const live = this.devices.get(deviceId)
      return this.request(deviceId, 'switches', {
        switches: switchesPayload(live, outlets),
      })
    })
    return created.result
  }

  async sendAll(deviceId, on, capability) {
    if (this.requireCapability && !verifyCapability(capability, deviceId)) {
      throw new Error('unauthorized capability')
    }
    const device = this.devices.get(deviceId)
    if (!device) throw new Error('unknown device')
    const value = on ? 'on' : 'off'
    const count = Math.max(device.channels || 1, 1)
    const outlets = new Map()
    for (let index = 0; index < count; index += 1) outlets.set(index, value)
    return this.enqueue(deviceId, () => this.request(deviceId, 'switches', {
      switches: [...outlets].map(([outlet, state]) => ({ switch: state, outlet })),
    }))
  }

  enqueue(deviceId, task) {
    const previous = this.queues.get(deviceId) || Promise.resolve()
    const result = previous.then(task, task)
    this.queues.set(deviceId, result.catch(() => {}))
    return result
  }

  async request(deviceId, suffix, params, attempt = 0) {
    const live = this.devices.get(deviceId)
    if (!live?.ip || !live.lanKey) {
      throw new Error(`${live?.name || deviceId} has no LAN address`)
    }
    const sealed = seal(live.lanKey, params)
    let body
    try {
      body = await withTimeout(Promise.resolve().then(() => this.postJson(live.ip, `/zeroconf/${suffix}`, {
        ...sealed,
        deviceid: deviceId,
        encrypt: true,
        selfApikey: '123',
        sequence: this.nextSequence(),
      }, this.timeoutMs)), this.timeoutMs)
    } catch (error) {
      if (error.code === 'ECONNRESET' && attempt < 2) {
        await delay(80 * (attempt + 1))
        return this.request(deviceId, suffix, params, attempt + 1)
      }
      throw error
    }
    if (!body || body.error !== 0) {
      throw new Error(`${live.name} LAN error ${body?.error ?? 'empty'}`)
    }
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
    try {
      return Boolean(await this.probePort(live.ip, timeoutMs))
    } catch {
      return false
    }
  }

  reprobeDevice(deviceId) {
    const now = Date.now()
    const last = this.reprobedAt.get(deviceId) || 0
    if (now - last < REPROBE_COOLDOWN_MS) return
    this.reprobedAt.set(deviceId, now)
    this.queryDevice(deviceId)
    this.query()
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
        if (!device.lanKey || kindOf(device.uiid) === 'motion') return false
        if (targetDeviceId) return device.deviceId === targetDeviceId
        return !device.ip
      })
      if (targets.length === 0) return

      for (const device of targets) this.queryDevice(device.deviceId)
      await delay(250)

      const remaining = targets.filter((device) => targetDeviceId || !device.ip)
      if (remaining.length === 0) return

      const known = new Set(
        [...this.devices.values()]
          .filter((device) => device.deviceId !== targetDeviceId && device.ip)
          .map((device) => device.ip),
      )
      const hosts = []
      for (const prefix of ipv4Subnets()) {
        for (let octet = 1; octet <= 254; octet += 1) hosts.push(`${prefix}${octet}`)
      }
      const open = []
      for (let index = 0; index < hosts.length; index += 24) {
        const slice = hosts.slice(index, index + 24)
        const found = await Promise.all(slice.map(async (ip) => (await portOpen(ip, 450)) ? ip : null))
        open.push(...found.filter((ip) => ip && !known.has(ip)))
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
      const sealed = seal(device.lanKey, {})
      const body = await this.postJson(ip, '/zeroconf/info', {
        ...sealed,
        deviceid: device.deviceId,
        encrypt: true,
        selfApikey: '123',
        sequence: this.nextSequence(),
      }, 800)
      return body?.error === 0 && body.deviceid === device.deviceId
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
      if (device.lanKey && kindOf(device.uiid) !== 'motion') {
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
      const device = deviceId && this.devices.get(deviceId)
      if (!device?.lanKey) continue
      const ip = addresses.get(record.name)
        || addresses.get(srvTargets.get(record.name))
        || addresses.get(`eWeLink_${deviceId}.local`)
        || senderIp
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

export function switchesPayload(device, updates) {
  const count = Math.max(
    device?.channels || 0,
    device?.outlets?.length || 0,
    ...[...updates.keys()].map((index) => index + 1),
    1,
  )
  const known = []
  for (let index = 0; index < count; index += 1) {
    const next = updates.get(index) || device?.outlets?.[index]
    if (!next) return [...updates].map(([outlet, state]) => ({ switch: state, outlet }))
    known.push({ switch: next, outlet: index })
  }
  return known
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

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))
    }, ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
