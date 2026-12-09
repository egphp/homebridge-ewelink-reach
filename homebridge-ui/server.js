import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import process from 'node:process'
import { join } from 'node:path'

import {
  backfillFromHomebridgeLog,
  defaultHistoryPath,
  HISTORY_WINDOW_MS,
  loadHapPairedPermissions,
  loadHistory,
  saveHistory,
} from '../lib/history.js'
import { kindOf } from '../lib/kinds.js'
import { defaultRegistryPath, loadRegistry } from '../lib/registry.js'

const { env } = process
const storagePath = env.HOMEBRIDGE_STORAGE_PATH || undefined

function readPublicRulesConfig(basePath) {
  try {
    const cfgPath = join(basePath || join(homedir(), '.homebridge'), 'config.json')
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
    const plat = (cfg?.platforms || []).find((p) => p?.platform === 'eWeLink') || {}
    return {
      alwaysOnDevices: Array.isArray(plat.alwaysOnDevices) ? plat.alwaysOnDevices : [],
      autoOffDevices: Array.isArray(plat.autoOffDevices) ? plat.autoOffDevices : [],
      autoOffMinutes: Number(plat.autoOffMinutes) > 0 ? Number(plat.autoOffMinutes) : 60,
      syncDeletedDevices: plat.syncDeletedDevices !== false,
    }
  } catch {
    return {
      alwaysOnDevices: [],
      autoOffDevices: [],
      autoOffMinutes: 60,
      syncDeletedDevices: true,
    }
  }
}

function buildDashboardData() {
  const nowMs = Date.now()
  const registryPath = defaultRegistryPath(storagePath)
  const historyPath = defaultHistoryPath(storagePath)
  const rules = readPublicRulesConfig(storagePath)
  const devices = loadRegistry(registryPath).filter((d) => d && d.uiid !== 168 && d.uiid !== 66)

  let events = loadHistory(historyPath, nowMs, HISTORY_WINDOW_MS)
  if (events.length === 0 && storagePath) {
    const imported = backfillFromHomebridgeLog(join(storagePath, 'homebridge.log'), devices, nowMs, HISTORY_WINDOW_MS)
    if (imported.length > 0) {
      events = saveHistory(historyPath, imported, nowMs, HISTORY_WINDOW_MS)
    }
  }

  const paired = loadHapPairedPermissions(storagePath)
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
    devices: deviceRows,
    events: newestFirst,
  }
}

process.on('message', (request) => {
  if (!request || typeof request !== 'object' || request.action !== 'request') return
  const { requestId, path } = request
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
