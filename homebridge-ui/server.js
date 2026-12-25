import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import { arch, homedir, hostname, platform as osPlatform } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import {
  defaultCloudControlPath,
  defaultCloudStatusPath,
  readCloudControl,
  readCloudStatus,
  writeCloudControl,
} from '../lib/cloud-control.js'
import {
  backfillFromHomebridgeLog,
  defaultHistoryPath,
  HISTORY_WINDOW_MS,
  loadHapPairedPermissions,
  loadHistory,
  saveHistory,
} from '../lib/history.js'
import { kindOf } from '../lib/kinds.js'
import {
  controlAllowed,
  DEFAULT_ANNUAL_CHECKOUT_URL,
  DEFAULT_CHECKOUT_URL,
  defaultBridgeIdPath,
  defaultLicensePath,
  isTrialLicenseKey,
  isValidLicenseKeyFormat,
  keyHashOf,
  persistBridgeId,
  readLicenseEnvelope,
  readPersistedBridgeId,
  saveLicenseEnvelope,
  startTrialLicense,
} from '../lib/license.js'
import { PLUGIN_VERSION } from '../lib/platform.js'
import {
  defaultMotionDeadlinesPath,
  defaultRegistryPath,
  loadMotionState,
  loadRegistry,
} from '../lib/registry.js'
import { buildRedactedDiagnostics, classifyWifiRssi } from '../lib/telemetry.js'

const { env } = process
const storagePath = env.HOMEBRIDGE_STORAGE_PATH || undefined

function sanitizePublicMotionRules(rawRules) {
  if (!Array.isArray(rawRules)) return []
  return rawRules
    .filter((r) => r?.camera && Array.isArray(r.devices) && r.devices.length > 0)
    .map((r) => ({
      camera: String(r.camera),
      devices: r.devices.map((x) => String(x || '').trim()).filter(Boolean),
      timeoutMinutes: Number(r.timeoutMinutes) > 0 ? Number(r.timeoutMinutes) : 60,
      manualOffCooldownSeconds: Number.isFinite(Number(r.manualOffCooldownSeconds)) && Number(r.manualOffCooldownSeconds) >= 0
        ? Number(r.manualOffCooldownSeconds)
        : 60,
    }))
}

function readRawPlatformConfig(basePath) {
  try {
    const cfgPath = join(basePath || join(homedir(), '.homebridge'), 'config.json')
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
    return (cfg?.platforms || []).find((p) => p?.platform === 'eWeLink') || {}
  } catch {
    return {}
  }
}

export function readPublicRulesConfig(basePath) {
  const plat = readRawPlatformConfig(basePath)
  return {
    alwaysOnDevices: Array.isArray(plat.alwaysOnDevices) ? plat.alwaysOnDevices : [],
    autoOffDevices: Array.isArray(plat.autoOffDevices) ? plat.autoOffDevices : [],
    autoOffMinutes: Number(plat.autoOffMinutes) > 0 ? Number(plat.autoOffMinutes) : 60,
    overloadCutDevices: Array.isArray(plat.overloadCutDevices) ? plat.overloadCutDevices : [],
    deviceOverrides: (plat.deviceOverrides && typeof plat.deviceOverrides === 'object' && !Array.isArray(plat.deviceOverrides))
      ? plat.deviceOverrides
      : {},
    frigateMotionRules: sanitizePublicMotionRules(plat.frigateMotionRules),
    syncDeletedDevices: plat.syncDeletedDevices !== false,
    cloudAutoReconnect: plat.cloudAutoReconnect !== false,
    diyMode: plat.diyMode !== false,
  }
}

function resolveUiBridgeId(basePath = storagePath) {
  const plat = readRawPlatformConfig(basePath)
  const bridgeUser = plat?._bridge?.username || ''
  const persisted = readPersistedBridgeId(defaultBridgeIdPath(basePath), bridgeUser)
  if (persisted) return persisted
  const envLic = readLicenseEnvelope(defaultLicensePath(basePath))
  if (envLic.grant?.bridgeId && /^HB-[A-F0-9]{24}$/.test(envLic.grant.bridgeId)) {
    return envLic.grant.bridgeId
  }
  const fp = createHash('sha256')
    .update([hostname(), arch(), osPlatform(), basePath || join(homedir(), '.homebridge'), bridgeUser].join('|'), 'utf8')
    .digest('hex')
    .slice(0, 24)
    .toUpperCase()
  return `HB-${fp}`
}

function buildLicenseSummary(basePath = storagePath) {
  const plat = readRawPlatformConfig(basePath)
  const key = String(plat.licenseKey || '').trim().toUpperCase()
  const envLic = readLicenseEnvelope(defaultLicensePath(basePath))
  const bridgeId = resolveUiBridgeId(basePath)
  const hasValidKey = isValidLicenseKeyFormat(key)
  const proActive = hasValidKey && Boolean(envLic.grant) && controlAllowed(envLic.grant, new Date(), {
    expectedKeyHash: keyHashOf(key),
    expectedBridgeId: envLic.grant.bridgeId || bridgeId,
    highWaterMs: envLic.highWaterMs || 0,
  })
  const isLifetime = proActive && envLic.grant?.lifetime === true
  const isTrial = proActive && (envLic.grant?.plan === 'trial' || isTrialLicenseKey(key))
  const tier = isLifetime ? 'lifetime' : (isTrial ? 'trial' : (proActive ? 'pro' : 'free'))
  return {
    tier,
    isPro: proActive,
    isLifetime,
    isTrial,
    paidUntil: envLic.grant?.paidUntil || null,
    checkoutUrl: DEFAULT_CHECKOUT_URL,
    annualCheckoutUrl: DEFAULT_ANNUAL_CHECKOUT_URL,
  }
}

function buildCloudStatus(rules, basePath = storagePath) {
  const controlPath = defaultCloudControlPath(basePath)
  const control = readCloudControl(controlPath)
  const runtime = readCloudStatus(defaultCloudStatusPath(basePath)) || control.runtime
  const now = Date.now()
  const effectivePaused = control.paused === true && (!control.pauseUntil || control.pauseUntil > now)
  const effectiveAutoReconnect = typeof control.autoReconnect === 'boolean'
    ? control.autoReconnect
    : rules.cloudAutoReconnect !== false
  return {
    paused: effectivePaused,
    pausedAt: effectivePaused ? control.pausedAt : null,
    pauseUntil: effectivePaused ? control.pauseUntil : null,
    autoReconnect: effectiveAutoReconnect,
    configAutoReconnect: rules.cloudAutoReconnect !== false,
    cloudUp: effectivePaused ? false : (runtime ? runtime.cloudUp === true : null),
    lastReason: runtime?.lastReason || control.reason || null,
    updatedAt: runtime?.updatedAt || control.updatedAt || null,
  }
}

function handleCloudControl(payload = {}) {
  const controlPath = defaultCloudControlPath(storagePath)
  const rules = readPublicRulesConfig(storagePath)
  const now = Date.now()
  const action = String(payload?.action || '').trim().toLowerCase()

  if (action === 'pause') {
    const mins = Number(payload?.minutes)
    const pauseUntil = Number(mins) > 0 && Number.isFinite(mins) ? now + Math.round(mins * 60000) : null
    writeCloudControl(controlPath, {
      paused: true,
      pausedAt: now,
      pauseUntil,
      reason: 'paused for eWeLink app pairing',
      updatedAt: now,
    })
    return buildCloudStatus(rules)
  }

  if (action === 'resume') {
    const patch = {
      paused: false,
      pausedAt: null,
      pauseUntil: null,
      reason: null,
      resumeRequestedAt: now,
      updatedAt: now,
    }
    if (payload?.enableAutoReconnect === true) {
      patch.autoReconnect = true
    }
    writeCloudControl(controlPath, patch)
    return buildCloudStatus(rules)
  }

  if (action === 'set-auto-reconnect') {
    const enabled = payload?.enabled !== false
    writeCloudControl(controlPath, {
      autoReconnect: enabled,
      updatedAt: now,
    })
    return buildCloudStatus(rules)
  }

  throw new Error(`Unsupported cloud-control action: ${action || 'empty'}`)
}

function probeTcp8081(ip, timeoutMs = 850) {
  return new Promise((resolve) => {
    const started = Date.now()
    const socket = net.connect({ host: ip, port: 8081 })
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      const latencyMs = Date.now() - started
      socket.removeAllListeners()
      if (ok) {
        try { socket.end() } catch { /* ignore */ }
        setTimeout(() => { try { socket.destroy() } catch { /* ignore */ } }, 60).unref?.()
      } else {
        socket.destroy()
      }
      resolve({ ok, ip, latencyMs })
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

async function handlePingDevice(payload = {}, customStoragePath = storagePath) {
  const deviceId = String(payload?.deviceId || '').trim()
  const devices = loadRegistry(defaultRegistryPath(customStoragePath))
  const dev = devices.find((d) => d?.deviceId === deviceId)
  if (!dev) return { ok: false, deviceId, reason: 'device_not_found' }
  if (!dev.ip) return { ok: false, deviceId, ip: null, reason: 'no_lan_ip' }
  const res = await probeTcp8081(dev.ip, 850)
  return { ...res, deviceId }
}

async function handleStartTrial(customStoragePath = storagePath) {
  const plat = readRawPlatformConfig(customStoragePath)
  const bridgeUser = plat?._bridge?.username || ''
  const bridgeId = resolveUiBridgeId(customStoragePath)
  persistBridgeId(defaultBridgeIdPath(customStoragePath), bridgeUser, bridgeId)
  const res = await startTrialLicense({ bridgeId, version: PLUGIN_VERSION })
  if (res.ok && res.active && res.grant && res.licenseKey) {
    saveLicenseEnvelope(defaultLicensePath(customStoragePath), res.grant, Date.now())
  }
  return res
}

export function buildDashboardData(customStoragePath = storagePath) {
  const nowMs = Date.now()
  const registryPath = defaultRegistryPath(customStoragePath)
  const historyPath = defaultHistoryPath(customStoragePath)
  const motionPath = defaultMotionDeadlinesPath(customStoragePath)
  const rules = readPublicRulesConfig(customStoragePath)
  const motion = loadMotionState(motionPath)
  const license = buildLicenseSummary(customStoragePath)
  const devices = loadRegistry(registryPath).filter((d) => d && kindOf(d.uiid, d) !== 'hub')

  let events = loadHistory(historyPath, nowMs, HISTORY_WINDOW_MS)
  if (events.length === 0 && customStoragePath) {
    const imported = backfillFromHomebridgeLog(join(customStoragePath, 'homebridge.log'), devices, nowMs, HISTORY_WINDOW_MS)
    if (imported.length > 0) {
      events = saveHistory(historyPath, imported, nowMs, HISTORY_WINDOW_MS)
    }
  }

  const paired = loadHapPairedPermissions(customStoragePath)
  const deviceRows = devices.map((d) => {
    const rssi = d.netHealth?.rssi ?? d.rssi ?? null
    return {
      deviceId: d.deviceId,
      name: d.name,
      uiid: d.uiid ?? null,
      kind: kindOf(d.uiid, d),
      model: d.model || `UIID ${d.uiid}`,
      diy: Boolean(d.diy),
      ip: d.ip || null,
      online: d.online !== false,
      cloudOnline: typeof d.cloudOnline === 'boolean' ? d.cloudOnline : null,
      lanOnline: typeof d.lanOnline === 'boolean' ? d.lanOnline : null,
      offlineReason: d.offlineReason || null,
      lastSeenAt: d.lastSeenAt || null,
      outlets: Array.isArray(d.outlets) ? d.outlets : [],
      channels: d.channels || 1,
      names: d.names && typeof d.names === 'object' ? d.names : {},
      autoOffDeadlines: d.autoOffDeadlines && typeof d.autoOffDeadlines === 'object' ? d.autoOffDeadlines : null,
      rssi,
      signalQuality: d.netHealth?.signalQuality || classifyWifiRssi(rssi),
      avgLatencyMs: d.netHealth?.avgLatencyMs ?? d.netHealth?.lastLatencyMs ?? null,
      lossPct: d.netHealth?.lossPct ?? null,
      telemetry: d.telemetry || null,
      temperatureC: d.temperatureC ?? null,
      humidityPct: d.humidityPct ?? null,
    }
  })

  const newestFirst = [...events].sort((a, b) => b.ts - a.ts)
  const offlineCount = deviceRows.filter((d) => !d.online).length
  const weakSignalCount = deviceRows.filter((d) => d.signalQuality === 'weak' || (typeof d.lossPct === 'number' && d.lossPct >= 25)).length
  const totalPowerW = Math.round(deviceRows.reduce((acc, d) => acc + (Number(d.telemetry?.powerW) || 0), 0) * 10) / 10
  const internalCount = newestFirst.filter((e) => e.direction === 'internal').length
  const externalCount = newestFirst.filter((e) => e.direction === 'external').length

  return {
    version: PLUGIN_VERSION,
    windowHours: 48,
    generatedAt: new Date(nowMs).toISOString(),
    pairedCount: Object.keys(paired).length,
    license,
    summary: {
      totalDevices: deviceRows.length,
      onlineDevices: deviceRows.length - offlineCount,
      offlineDevices: offlineCount,
      weakSignalDevices: weakSignalCount,
      totalPowerW,
      totalEvents: newestFirst.length,
      internalEvents: internalCount,
      externalEvents: externalCount,
    },
    rules,
    motion,
    cloud: buildCloudStatus(rules, customStoragePath),
    devices: deviceRows,
    events: newestFirst,
  }
}

export function buildDiagnosticsPayload(customStoragePath = storagePath) {
  const dash = buildDashboardData(customStoragePath)
  return buildRedactedDiagnostics({
    version: PLUGIN_VERSION,
    bridgeId: resolveUiBridgeId(customStoragePath),
    cloud: dash.cloud,
    summary: dash.summary,
    rules: dash.rules,
    devices: dash.devices,
    events: dash.events,
  })
}

const isDirectEntry = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

if (isDirectEntry) {
  process.on('message', async (request) => {
    if (!request || typeof request !== 'object' || request.action !== 'request') return
    const { requestId, path } = request
    const body = request.body !== undefined ? request.body : request.payload
    const reply = (success, data) => {
      process.send?.({
        action: 'response',
        payload: { requestId, success, data },
      })
    }
    try {
      if (path === '/dashboard' || path === '/history') {
        reply(true, buildDashboardData())
        return
      }
      if (path === '/cloud-control') {
        reply(true, handleCloudControl(body))
        return
      }
      if (path === '/ping-device') {
        reply(true, await handlePingDevice(body))
        return
      }
      if (path === '/start-trial') {
        reply(true, await handleStartTrial())
        return
      }
      if (path === '/diagnostics') {
        reply(true, buildDiagnosticsPayload())
        return
      }
      reply(false, { message: `Unknown route: ${path}` })
    } catch (error) {
      reply(false, { message: error?.message || 'Internal UI server error' })
    }
  })

  process.send?.({ action: 'ready', payload: { server: true } })
}
