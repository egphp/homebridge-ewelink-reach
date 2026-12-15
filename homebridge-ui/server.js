import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import process from 'node:process'
import { join } from 'node:path'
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
  defaultMotionDeadlinesPath,
  defaultRegistryPath,
  loadMotionState,
  loadRegistry,
} from '../lib/registry.js'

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

export function readPublicRulesConfig(basePath) {
  try {
    const cfgPath = join(basePath || join(homedir(), '.homebridge'), 'config.json')
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
    const plat = (cfg?.platforms || []).find((p) => p?.platform === 'eWeLink') || {}
    return {
      alwaysOnDevices: Array.isArray(plat.alwaysOnDevices) ? plat.alwaysOnDevices : [],
      autoOffDevices: Array.isArray(plat.autoOffDevices) ? plat.autoOffDevices : [],
      autoOffMinutes: Number(plat.autoOffMinutes) > 0 ? Number(plat.autoOffMinutes) : 60,
      frigateMotionRules: sanitizePublicMotionRules(plat.frigateMotionRules),
      syncDeletedDevices: plat.syncDeletedDevices !== false,
      cloudAutoReconnect: plat.cloudAutoReconnect !== false,
    }
  } catch {
    return {
      alwaysOnDevices: [],
      autoOffDevices: [],
      autoOffMinutes: 60,
      frigateMotionRules: [],
      syncDeletedDevices: true,
      cloudAutoReconnect: true,
    }
  }
}

function buildCloudStatus(rules, basePath = storagePath) {
  const controlPath = defaultCloudControlPath(basePath)
  const control = readCloudControl(controlPath)
  // Runtime status comes from the plugin's own file (no write race with this UI);
  // older plugin versions still keep it inside cloud-control.json.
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
    const pauseUntil = Number.isFinite(mins) && mins > 0 ? now + Math.round(mins * 60000) : null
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

export function buildDashboardData(customStoragePath = storagePath) {
  const nowMs = Date.now()
  const registryPath = defaultRegistryPath(customStoragePath)
  const historyPath = defaultHistoryPath(customStoragePath)
  const motionPath = defaultMotionDeadlinesPath(customStoragePath)
  const rules = readPublicRulesConfig(customStoragePath)
  const motion = loadMotionState(motionPath)
  const devices = loadRegistry(registryPath).filter((d) => d && d.uiid !== 168 && d.uiid !== 66)

  let events = loadHistory(historyPath, nowMs, HISTORY_WINDOW_MS)
  if (events.length === 0 && customStoragePath) {
    const imported = backfillFromHomebridgeLog(join(customStoragePath, 'homebridge.log'), devices, nowMs, HISTORY_WINDOW_MS)
    if (imported.length > 0) {
      events = saveHistory(historyPath, imported, nowMs, HISTORY_WINDOW_MS)
    }
  }

  const paired = loadHapPairedPermissions(customStoragePath)
  const deviceRows = devices.map((d) => ({
    deviceId: d.deviceId,
    name: d.name,
    kind: kindOf(d.uiid),
    model: d.model || `UIID ${d.uiid}`,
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
  }))

  const newestFirst = [...events].sort((a, b) => b.ts - a.ts)
  const offlineCount = deviceRows.filter((d) => !d.online).length
  const internalCount = newestFirst.filter((e) => e.direction === 'internal').length
  const externalCount = newestFirst.filter((e) => e.direction === 'external').length

  return {
    windowHours: 48,
    generatedAt: new Date(nowMs).toISOString(),
    pairedCount: Object.keys(paired).length,
    summary: {
      totalDevices: deviceRows.length,
      onlineDevices: deviceRows.length - offlineCount,
      offlineDevices: offlineCount,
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

const isDirectEntry = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

if (isDirectEntry) {
  process.on('message', (request) => {
    if (!request || typeof request !== 'object' || request.action !== 'request') return
    const { requestId, path } = request
    const body = request.body !== undefined ? request.body : request.payload
    try {
      if (path === '/dashboard' || path === '/history') {
        process.send?.({
          action: 'response',
          payload: {
            requestId,
            success: true,
            data: buildDashboardData(),
          },
        })
        return
      }
      if (path === '/cloud-control') {
        process.send?.({
          action: 'response',
          payload: {
            requestId,
            success: true,
            data: handleCloudControl(body),
          },
        })
        return
      }
      process.send?.({
        action: 'response',
        payload: {
          requestId,
          success: false,
          data: { message: `Unknown route: ${path}` },
        },
      })
    } catch (error) {
      process.send?.({
        action: 'response',
        payload: {
          requestId,
          success: false,
          data: { message: error?.message || 'Internal UI server error' },
        },
      })
    }
  })

  process.send?.({ action: 'ready', payload: { server: true } })
}
