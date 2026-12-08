#!/usr/bin/env node
import process from 'node:process'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  backfillFromHomebridgeLog,
  defaultHistoryPath,
  HISTORY_WINDOW_MS,
  loadHistory,
  saveHistory,
} from './history.js'
import { kindOf } from './kinds.js'
import { defaultRegistryPath, loadRegistry } from './registry.js'

const { env } = process
const storagePath = env.HOMEBRIDGE_STORAGE_PATH || join(homedir(), '.homebridge')
const nowMs = Date.now()
const devices = loadRegistry(defaultRegistryPath(storagePath)).filter((d) => d && d.uiid !== 168 && d.uiid !== 66)
const historyPath = defaultHistoryPath(storagePath)

let events = loadHistory(historyPath, nowMs, HISTORY_WINDOW_MS)
if (events.length === 0) {
  const imported = backfillFromHomebridgeLog(join(storagePath, 'homebridge.log'), devices, nowMs, HISTORY_WINDOW_MS)
  if (imported.length > 0) {
    events = saveHistory(historyPath, imported, nowMs, HISTORY_WINDOW_MS)
  }
}

const offline = devices.filter((d) => d.online === false)
console.log(`\neWeLink Reach — Device Status (${devices.length - offline.length} Online / ${offline.length} Offline)`)
console.log('─'.repeat(92))
for (const d of devices) {
  const status = d.online === false ? 'OFFLINE (No Response)' : 'ONLINE'
  const state = kindOf(d.uiid) === 'motion'
    ? 'sensor'
    : (Array.isArray(d.outlets) && d.outlets.length ? d.outlets.slice(0, d.channels || 1).join(',') : 'unknown')
  console.log(
    `${d.name.padEnd(24)} | ${status.padEnd(22)} | ${String(d.ip || 'no-lan-ip').padEnd(15)} | state=${state}`,
  )
}

const newestFirst = [...events].sort((a, b) => b.ts - a.ts)
console.log(`\nLast 48 Hours Activity History (${newestFirst.length} events · ${historyPath})`)
console.log('─'.repeat(92))
if (newestFirst.length === 0) {
  console.log('No events recorded in the last 48 hours.')
} else {
  for (const ev of newestFirst.slice(0, 60)) {
    const time = new Date(ev.ts).toLocaleString()
    const dir = ev.direction === 'external' ? 'EXTERNAL' : 'INTERNAL'
    const stUpper = String(ev.state || '').toUpperCase()
    const st = ev.ok === false && stUpper !== 'OFFLINE' && stUpper !== 'FAILED' ? `${stUpper} (FAIL)` : stUpper
    console.log(
      `[${time}] ${dir.padEnd(8)} | ${(ev.channelName || ev.deviceName).padEnd(20)} | ${st.padEnd(10)} | ${ev.actor}${ev.detail ? ` — ${ev.detail}` : ''}`,
    )
  }
}
