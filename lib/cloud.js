import { createHmac, randomBytes } from 'node:crypto'

import { verifyCapability } from './license.js'

// Public CoolKit client id shipped by the MIT eWeLink plugin. Not an account secret.
const APP_ID = 'Uw83EKZFxdif7XFXEsrpduz5YyjP7nTl'
const APP_SECRET = 'mXLOjea0woSMvK9gw7Fjsy7YlFO4iSu6'

export class CloudLink {
  constructor(options = {}) {
    this.username = options.username
    this.password = options.password
    this.countryCode = options.countryCode || '+20'
    this.httpHost = options.httpHost || 'eu-apia.coolkit.cc'
    this.log = options.log || (() => {})
    this.onDevices = options.onDevices || (() => {})
    this.onUpdate = options.onUpdate || (() => {})
    this.fetch = options.fetch || globalThis.fetch
    this.WebSocket = options.WebSocket || globalThis.WebSocket
    this.requireCapability = options.requireCapability === true
    this.autoReconnect = options.autoReconnect !== false
    this.paused = options.paused === true
    this.onStateChange = options.onStateChange || (() => {})
    this.up = false
    this.closed = false
    this.attempt = 0
    this.lastSeq = 0
    this.lastSendAt = 0
    this.lastReason = null
    this.socket = null
    this.pending = new Map()
    this.connecting = null
    this.connectingGen = 0
    this.generation = 0
    this.ping = null
    this.watchdog = null
    this.lastInboundAt = 0
  }

  getStatus() {
    return {
      up: this.up,
      paused: this.paused,
      autoReconnect: this.autoReconnect,
      hasCredentials: Boolean(this.username && this.password),
      attempt: this.attempt,
      lastReason: this.lastReason,
    }
  }

  emitState() {
    try {
      this.onStateChange(this.getStatus())
    } catch { /* ignore listener errors */ }
  }

  // Must remain a 13-digit millisecond integer string for CoolKit WS & V2 devices.
  nextSequence() {
    const now = Date.now()
    this.lastSeq = now > this.lastSeq ? now : this.lastSeq + 1
    return String(this.lastSeq)
  }

  start() {
    if (!this.username || !this.password) {
      this.log('cloud credentials absent, LAN only')
      this.emitState()
      return Promise.resolve(false)
    }
    if (this.paused) {
      this.log('cloud paused (pairing mode), LAN stays up')
      this.emitState()
      return Promise.resolve(false)
    }
    return this.connect().catch((error) => {
      this.up = false
      this.lastReason = error.message
      this.log(`cloud unavailable, LAN stays up: ${error.message}`)
      this.schedule()
      this.emitState()
      return false
    })
  }

  // Never runs twice concurrently (schedule() timer, resume() and start() can
  // all call it): callers share the in-flight attempt. pause()/stop() bump
  // `generation`, so a connect that began before a pause is not reused by the
  // resume that follows it.
  connect() {
    if (this.connecting && this.connectingGen === this.generation) return this.connecting
    const previous = this.connecting
    const gen = this.generation
    const run = (async () => {
      if (previous) await previous.catch(() => {})
      return this.connectOnce(gen)
    })()
    const tracked = run.finally(() => {
      if (this.connecting === tracked) this.connecting = null
    })
    this.connecting = tracked
    this.connectingGen = gen
    return tracked
  }

  async connectOnce(gen) {
    const cancelled = () => this.closed || this.paused || gen !== this.generation
    if (cancelled()) return false
    const auth = await this.login()
    if (cancelled()) return false
    this.token = auth.at
    this.apiKey = auth.apikey
    const homes = await this.homes()
    if (cancelled()) return false
    const devices = []
    for (const homeId of homes) {
      devices.push(...await this.things(homeId))
    }
    if (cancelled()) return false
    this.onDevices(devices, { authoritative: true })
    await this.openSocket()
    if (cancelled()) {
      this.up = false
      await this.closeSocket()
      return false
    }
    // Only now is the cloud really usable: login alone does not make it "up".
    this.up = true
    this.attempt = 0
    this.lastReason = null
    this.emitState()
    return true
  }

  // Re-fetches authoritative cloud device states using the existing Bearer token
  // without calling login() (so the active WebSocket session is never kicked).
  async fetchDevices() {
    if (!this.token || this.closed) return null
    const homes = await this.homes()
    const devices = []
    for (const homeId of homes) {
      devices.push(...await this.things(homeId))
    }
    this.onDevices(devices, { authoritative: true })
    return devices
  }

  async login() {
    const data = { countryCode: this.countryCode, password: this.password }
    if (this.username.includes('@')) data.email = this.username
    else data.phoneNumber = this.username
    const sign = createHmac('sha256', APP_SECRET).update(JSON.stringify(data)).digest('base64')
    const response = await this.fetch(`https://${this.httpHost}/v2/user/login`, {
      method: 'POST',
      headers: {
        authorization: `Sign ${sign}`,
        'content-type': 'application/json',
        'x-ck-appid': APP_ID,
        'x-ck-nonce': randomBytes(4).toString('hex'),
      },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(8000),
    })
    const body = await response.json()
    if (body.error === 10004 && body.data?.region) {
      const region = body.data.region
      this.httpHost = region === 'cn' ? 'cn-apia.coolkit.cn' : `${region}-apia.coolkit.cc`
      return this.login()
    }
    if (!body.data?.at) throw new Error(body.msg || `login ${body.error}`)
    return { at: body.data.at, apikey: body.data.user.apikey }
  }

  async homes() {
    const body = await this.authed('GET', '/v2/family')
    if (body.error !== 0) throw new Error('homes failed')
    return (body.data?.familyList || []).map((home) => home.id)
  }

  async things(familyId) {
    const body = await this.authed('GET', `/v2/device/thing?num=0&familyid=${familyId}`)
    if (body.error !== 0) throw new Error('device list failed')
    return (body.data?.thingList || [])
      .map((entry) => entry.itemData)
      .filter((item) => item?.deviceid && item.extra?.uiid)
  }

  async authed(method, path) {
    const response = await this.fetch(`https://${this.httpHost}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
        'x-ck-appid': APP_ID,
        'x-ck-nonce': randomBytes(4).toString('hex'),
      },
      signal: AbortSignal.timeout(8000),
    })
    return response.json()
  }

  async openSocket() {
    const host = await this.wsHost()
    await this.closeSocket()
    const socket = new this.WebSocket(`wss://${host}:8080/api/ws`)
    this.socket = socket
    socket.addEventListener('error', () => {
      this.up = false
    })
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          try { socket.close() } catch { /* ignore */ }
          reject(new Error('cloud socket timeout'))
        }, 8000)
        socket.addEventListener('open', () => {
          clearTimeout(timer)
          resolve()
        })
        socket.addEventListener('error', () => {
          clearTimeout(timer)
          reject(new Error('cloud socket error'))
        })
      })
      this.lastInboundAt = Date.now()
      socket.addEventListener('message', (event) => {
        this.lastInboundAt = Date.now()
        try { this.onMessage(event.data) } catch { /* a bad cloud frame must not kill the bridge */ }
      })
      socket.addEventListener('close', () => {
        if (this.socket !== socket || this.closed) return
        this.stopHeartbeat()
        this.socket = null
        this.markDown('cloud socket closed')
      })
      const sequence = this.nextSequence()
      const reply = await this.send({
        action: 'userOnline',
        apikey: this.apiKey,
        appid: APP_ID,
        at: this.token,
        nonce: randomBytes(4).toString('hex'),
        sequence,
        ts: Math.floor(Date.now() / 1000),
        userAgent: 'app',
        version: 8,
      })
      this.startHeartbeat(socket, ((reply.config?.hbInterval || 90) + 7) * 1000)
    } catch (error) {
      // Do not leave a half-open socket (and its listeners) behind a failed connect.
      if (this.socket === socket) await this.closeSocket()
      throw error
    }
    this.log('cloud socket up, LAN still preferred')
  }

  // Ping every interval; the liveness watchdog terminates a socket that has
  // received nothing (no pong, no push) for ~2 intervals, which a half-dead TCP
  // connection never reports through a 'close' event on its own.
  startHeartbeat(socket, intervalMs) {
    this.stopHeartbeat()
    this.lastInboundAt = Date.now()
    this.ping = setInterval(() => {
      try { socket.send('ping') } catch { /* the watchdog or close handler reconnects */ }
    }, intervalMs)
    this.ping.unref?.()
    this.watchdog = setInterval(() => {
      if (this.socket !== socket) return
      if (Date.now() - this.lastInboundAt > intervalMs * 2) {
        this.dropSocket(socket, 'cloud socket silent (no heartbeat reply)')
      }
    }, Math.max(1000, Math.floor(intervalMs / 4)))
    this.watchdog.unref?.()
  }

  stopHeartbeat() {
    clearInterval(this.ping)
    clearInterval(this.watchdog)
    this.ping = null
    this.watchdog = null
  }

  dropSocket(socket, reason) {
    if (this.socket !== socket) return
    this.stopHeartbeat()
    this.socket = null
    try {
      if (typeof socket.terminate === 'function') socket.terminate()
      else socket.close()
    } catch { /* already gone */ }
    this.log(`${reason} — reconnecting`)
    this.markDown(reason)
  }

  async wsHost() {
    const response = await this.fetch(`https://${this.httpHost.replace('-api', '-disp')}/dispatch/app`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        appid: APP_ID,
        nonce: randomBytes(4).toString('hex'),
        ts: Math.floor(Date.now() / 1000),
        version: 8,
      }),
      signal: AbortSignal.timeout(6000),
    })
    const body = await response.json()
    if (body.domain) return body.domain
    const region = this.httpHost.split('-')[0]
    return `${region}-pconnect3.${region === 'cn' ? 'coolkit.cn' : 'coolkit.cc'}`
  }

  send(payload) {
    if (!this.socket || this.socket.readyState !== 1) {
      return Promise.reject(new Error('cloud down'))
    }
    const sequence = payload.sequence || this.nextSequence()
    payload.sequence = sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(sequence)
        reject(new Error('cloud timeout'))
      }, 8000)
      this.pending.set(sequence, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.socket.send(JSON.stringify(payload))
    })
  }

  updateDevice(device, params, capability) {
    if (this.requireCapability && !verifyCapability(capability, device?.deviceId)) {
      return Promise.reject(new Error('unauthorized capability'))
    }
    return this.send({
      action: 'update',
      apikey: device.apiKey,
      deviceid: device.deviceId,
      params,
      sequence: this.nextSequence(),
      ts: 0,
      userAgent: 'app',
    })
  }

  onMessage(raw) {
    const text = typeof raw === 'string' ? raw : raw.toString()
    if (text === 'pong') return
    let message
    try { message = JSON.parse(text) } catch { return }
    const waiter = message.sequence && this.pending.get(String(message.sequence))
    if (waiter) {
      this.pending.delete(String(message.sequence))
      if (message.error && message.error !== 0) waiter.reject(new Error(`cloud ${message.error}`))
      else waiter.resolve(message)
    }
    if (message.deviceid && message.params && message.action !== 'userOnline') {
      this.onUpdate(message.deviceid, message.params, {
        transport: 'cloud',
        action: message.action || 'update',
        userAgent: message.userAgent || null,
        from: message.from || null,
      })
    }
  }

  failPending(reason) {
    for (const waiter of this.pending.values()) waiter.reject(new Error(reason))
    this.pending.clear()
  }

  markDown(reason) {
    this.up = false
    this.lastReason = reason || null
    this.failPending(reason)
    this.schedule()
    this.emitState()
  }

  setAutoReconnect(enabled) {
    const next = enabled !== false
    if (this.autoReconnect === next) return
    this.autoReconnect = next
    if (!next) {
      clearTimeout(this.timer)
      this.log('cloud auto-reconnect disabled — staying offline on disconnect so eWeLink app stays logged in (LAN stays up)')
    } else {
      this.log('cloud auto-reconnect enabled')
    }
    this.emitState()
  }

  pause(reason = 'paused for eWeLink app pairing') {
    this.paused = true
    this.generation += 1
    this.up = false
    this.lastReason = reason
    clearTimeout(this.timer)
    this.failPending(reason)
    this.log('cloud paused for eWeLink app pairing — LAN stays active')
    this.emitState()
    return this.closeSocket()
  }

  resume({ reconnect = true } = {}) {
    this.paused = false
    this.attempt = 0
    this.lastReason = null
    clearTimeout(this.timer)
    this.emitState()
    if (!reconnect || this.closed || !this.username || !this.password) {
      return Promise.resolve(false)
    }
    return this.connect().catch((error) => {
      this.up = false
      this.lastReason = error.message
      this.log(`cloud reconnect failed, LAN stays up: ${error.message}`)
      this.schedule()
      this.emitState()
      return false
    })
  }

  schedule() {
    clearTimeout(this.timer)
    if (this.closed || this.paused) return
    if (!this.autoReconnect) {
      this.log('cloud auto-reconnect disabled — staying offline so eWeLink app stays logged in (LAN stays up)')
      return
    }
    this.attempt += 1
    const wait = Math.min(30000 * this.attempt, 300000)
    this.timer = setTimeout(() => {
      if (this.closed || this.paused || !this.autoReconnect) return
      this.connect().catch((error) => {
        this.up = false
        this.lastReason = error.message
        this.log(`cloud still down: ${error.message}`)
        this.schedule()
        this.emitState()
      })
    }, wait)
    this.timer.unref?.()
  }

  async closeSocket() {
    this.stopHeartbeat()
    const socket = this.socket
    this.socket = null
    if (!socket) return
    try { socket.close() } catch { /* already gone */ }
  }

  stop() {
    this.closed = true
    this.generation += 1
    clearTimeout(this.timer)
    this.failPending('stopped')
    return this.closeSocket()
  }

  close() {
    return this.stop()
  }
}
