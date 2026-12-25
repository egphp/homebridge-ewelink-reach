// Local LAN Electrical Power/Energy Telemetry, Wi-Fi Signal (RSSI/Latency/Loss)
// Diagnostics, Thermal/Watt Overload Auto-Cut Guard, and Redacted Support Bundle.

import { sanitizeHapName } from './registry.js'

const CENTI_SCALED_UIIDS = new Set([126, 165, 182, 190, 226, 276])
const MAX_LATENCY_SAMPLES = 20

function parseNumeric(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  const num = Number(raw)
  return Number.isFinite(num) ? num : null
}

// Normalize raw eWeLink LAN/Cloud power parameters into standard SI units:
// powerW (Watts), voltageV (Volts), currentA (Amps), energyKwh (kWh).
export function extractPowerTelemetry(device, params, nowMs = Date.now()) {
  if (!device || !params || typeof params !== 'object') return null

  const uiid = Number(device.uiid)
  let powerW = null
  let voltageV = null
  let currentA = null
  let dayKwh = null
  let monthKwh = null

  // Dual-channel metering (DUALR3 / DUALR3 Lite: actPow_00 / actPow_01 in 0.01W)
  if (
    params.actPow_00 !== undefined || params.actPow_01 !== undefined
    || params.voltage_00 !== undefined || params.current_00 !== undefined
  ) {
    const p0 = parseNumeric(params.actPow_00)
    const p1 = parseNumeric(params.actPow_01)
    if (p0 !== null || p1 !== null) {
      powerW = Math.round(((p0 || 0) + (p1 || 0))) / 100
    }
    const v0 = parseNumeric(params.voltage_00 ?? params.voltage_01)
    if (v0 !== null) voltageV = Math.round(v0) / 100
    const c0 = parseNumeric(params.current_00)
    const c1 = parseNumeric(params.current_01)
    if (c0 !== null || c1 !== null) {
      currentA = Math.round(((c0 || 0) + (c1 || 0))) / 100
    }
  }

  // Single-channel metering (POW / POWR2 / POWR3 / POW Elite / S31 / S40)
  const rawP = parseNumeric(params.power ?? params.actPow)
  const rawV = parseNumeric(params.voltage)
  const rawC = parseNumeric(params.current)

  // Detect centi-unit encoding (e.g. POW Elite UIID 182/190/226 sends voltage 22050 = 220.50V)
  const isCenti = CENTI_SCALED_UIIDS.has(uiid)
    && typeof params.power !== 'string'
    && ((rawV !== null && rawV > 1000) || (rawP !== null && rawP > 5000))
    || (rawV !== null && rawV > 1000)

  if (rawP !== null && powerW === null) {
    powerW = isCenti ? Math.round(rawP) / 100 : Math.round(rawP * 100) / 100
  }
  if (rawV !== null && voltageV === null) {
    voltageV = isCenti ? Math.round(rawV) / 100 : Math.round(rawV * 100) / 100
  }
  if (rawC !== null && currentA === null) {
    currentA = isCenti ? Math.round(rawC) / 100 : Math.round(rawC * 1000) / 1000
  }

  const rawDay = parseNumeric(params.dayKwh ?? params.oneKwhData)
  const rawMonth = parseNumeric(params.monthKwh ?? params.hundredDaysKwhData)
  if (rawDay !== null) dayKwh = rawDay > 500 ? Math.round(rawDay) / 100 : Math.round(rawDay * 1000) / 1000
  if (rawMonth !== null) monthKwh = rawMonth > 2000 ? Math.round(rawMonth) / 100 : Math.round(rawMonth * 1000) / 1000

  if (powerW === null && voltageV === null && currentA === null && dayKwh === null && monthKwh === null) {
    return null
  }

  const prev = (device.telemetry && typeof device.telemetry === 'object') ? device.telemetry : {}
  let totalWh = Number(prev.totalWh) || 0

  // Integrate real-time energy consumption (Wh) from previous power reading over elapsed time
  // (bounded to <= 15m gap so offline periods never hallucinate large kWh spikes).
  if (typeof prev.powerW === 'number' && prev.powerW > 0 && Number.isFinite(prev.updatedAt)) {
    const dtMs = nowMs - prev.updatedAt
    if (dtMs > 0 && dtMs <= 15 * 60 * 1000) {
      totalWh += (prev.powerW * dtMs) / 3600000
    }
  }
  if (monthKwh !== null && monthKwh * 1000 > totalWh) {
    totalWh = monthKwh * 1000
  } else if (dayKwh !== null && dayKwh * 1000 > totalWh) {
    totalWh = dayKwh * 1000
  }

  const next = {
    powerW: powerW !== null ? powerW : (prev.powerW ?? null),
    voltageV: voltageV !== null ? voltageV : (prev.voltageV ?? null),
    currentA: currentA !== null ? currentA : (prev.currentA ?? null),
    dayKwh: dayKwh !== null ? dayKwh : (prev.dayKwh ?? null),
    monthKwh: monthKwh !== null ? monthKwh : (prev.monthKwh ?? null),
    totalWh: Math.round(totalWh * 100) / 100,
    updatedAt: nowMs,
  }
  device.telemetry = next
  return next
}

export function classifyWifiRssi(rssi) {
  const dbm = parseNumeric(rssi)
  if (dbm === null || dbm >= 0) return null
  if (dbm >= -60) return 'excellent'
  if (dbm >= -70) return 'good'
  if (dbm >= -78) return 'fair'
  return 'weak'
}

export function recordNetworkSample(device, { rssi, latencyMs, ok } = {}, nowMs = Date.now()) {
  if (!device || typeof device !== 'object') return null
  const net = (device.netHealth && typeof device.netHealth === 'object')
    ? device.netHealth
    : { samples: [] }

  const dbm = parseNumeric(rssi)
  if (dbm !== null && dbm < 0) {
    net.rssi = Math.round(dbm)
    net.signalQuality = classifyWifiRssi(net.rssi)
  }

  if (typeof ok === 'boolean') {
    const samples = Array.isArray(net.samples) ? net.samples.slice(-(MAX_LATENCY_SAMPLES - 1)) : []
    const cleanLat = Number.isFinite(latencyMs) && latencyMs >= 0 ? Math.round(latencyMs) : null
    samples.push({ ok, ms: cleanLat, ts: nowMs })
    net.samples = samples
    if (cleanLat !== null && ok) net.lastLatencyMs = cleanLat
    const fails = samples.filter((s) => !s.ok).length
    net.lossPct = Math.round((fails / samples.length) * 100)
    const okLatencies = samples.filter((s) => s.ok && Number.isFinite(s.ms)).map((s) => s.ms)
    if (okLatencies.length > 0) {
      net.avgLatencyMs = Math.round(okLatencies.reduce((a, b) => a + b, 0) / okLatencies.length)
    }
  }

  net.updatedAt = nowMs
  device.netHealth = net
  return net
}

// Parse thermal / Watt overload auto-cut rules, e.g. ["Water Heater@2800W", "Heater@2200W@15s"]
export function parseOverloadRules(list, defaultHoldSeconds = 10) {
  if (!Array.isArray(list) || list.length === 0) return []
  const out = []
  for (const raw of list) {
    if (typeof raw === 'string') {
      const m = raw.trim().match(/^(.+?)@(\d+(?:\.\d+)?)w?(?:@(\d+)s?)?$/i)
      if (!m) continue
      const target = m[1].trim().toLowerCase()
      const maxWatts = Number(m[2])
      const holdSeconds = m[3] !== undefined ? Math.max(0, Number(m[3])) : defaultHoldSeconds
      if (target && Number.isFinite(maxWatts) && maxWatts > 0) {
        out.push({
          target,
          cleanTarget: sanitizeHapName(m[1], '').toLowerCase(),
          maxWatts,
          holdSeconds,
        })
      }
    } else if (raw && typeof raw === 'object') {
      const name = String(raw.device || raw.name || raw.id || '').trim()
      const maxWatts = Number(raw.maxWatts ?? raw.watts)
      const holdSeconds = Number.isFinite(Number(raw.holdSeconds)) ? Math.max(0, Number(raw.holdSeconds)) : defaultHoldSeconds
      if (name && Number.isFinite(maxWatts) && maxWatts > 0) {
        out.push({
          target: name.toLowerCase(),
          cleanTarget: sanitizeHapName(name, '').toLowerCase(),
          maxWatts,
          holdSeconds,
        })
      }
    }
  }
  return out
}

export function matchOverloadRule(device, rules) {
  if (!device || !Array.isArray(rules) || rules.length === 0) return null
  const id = String(device.deviceId || '').trim().toLowerCase()
  const name = String(device.name || '').trim().toLowerCase()
  const clean = sanitizeHapName(device.name || '', '').toLowerCase()
  return rules.find((r) => r.target === id || r.target === name || (r.cleanTarget && r.cleanTarget === clean)) || null
}

// Build a 100% secret-free support diagnostics bundle safe to share on GitHub Issues.
export function buildRedactedDiagnostics({ version, bridgeId, cloud, summary, rules, devices = [], events = [] } = {}) {
  return {
    plugin: 'homebridge-ewelink-reach',
    version: version || '1.1.0',
    generatedAt: new Date().toISOString(),
    bridgeIdPrefix: bridgeId ? `${String(bridgeId).slice(0, 9)}...` : null,
    cloud: {
      cloudUp: cloud?.cloudUp ?? null,
      paused: Boolean(cloud?.paused),
      autoReconnect: cloud?.autoReconnect !== false,
      lastReason: cloud?.lastReason || null,
    },
    summary: summary || {},
    rulesSummary: {
      alwaysOnCount: Array.isArray(rules?.alwaysOnDevices) ? rules.alwaysOnDevices.length : 0,
      autoOffCount: Array.isArray(rules?.autoOffDevices) ? rules.autoOffDevices.length : 0,
      overloadCutCount: Array.isArray(rules?.overloadCutDevices) ? rules.overloadCutDevices.length : 0,
      frigateRuleCount: Array.isArray(rules?.frigateMotionRules) ? rules.frigateMotionRules.length : 0,
    },
    devices: devices.map((d) => ({
      deviceIdSuffix: String(d.deviceId || '').slice(-4),
      name: d.name,
      kind: d.kind,
      uiid: d.uiid ?? null,
      model: d.model || null,
      diy: Boolean(d.diy),
      hasPinnedIp: Boolean(d.ip),
      online: d.online !== false,
      lanOnline: d.lanOnline ?? null,
      cloudOnline: d.cloudOnline ?? null,
      rssi: d.netHealth?.rssi ?? d.rssi ?? null,
      signalQuality: d.netHealth?.signalQuality ?? classifyWifiRssi(d.rssi),
      avgLatencyMs: d.netHealth?.avgLatencyMs ?? null,
      lossPct: d.netHealth?.lossPct ?? null,
      telemetry: d.telemetry ? {
        powerW: d.telemetry.powerW,
        voltageV: d.telemetry.voltageV,
        currentA: d.telemetry.currentA,
        totalWh: d.telemetry.totalWh,
      } : null,
    })),
    recentEventCount: Array.isArray(events) ? events.length : 0,
  }
}
