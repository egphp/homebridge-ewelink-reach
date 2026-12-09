import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function defaultCloudControlPath(storagePath) {
  const base = storagePath || join(homedir(), '.homebridge')
  return join(base, 'ewelink-reach', 'cloud-control.json')
}

// Runtime status the plugin reports (cloudUp, paused, ...). It lives in its own
// file so the plugin never read-modify-writes cloud-control.json, which the
// Homebridge UI writes concurrently (pause/resume/auto-reconnect requests).
export function defaultCloudStatusPath(storagePath) {
  const base = storagePath || join(homedir(), '.homebridge')
  return join(base, 'ewelink-reach', 'cloud-status.json')
}

function normalizeRuntime(raw) {
  if (!raw || typeof raw !== 'object') return null
  return {
    cloudUp: raw.cloudUp === true,
    paused: raw.paused === true,
    autoReconnect: raw.autoReconnect !== false,
    hasCredentials: raw.hasCredentials !== false,
    lastReason: typeof raw.lastReason === 'string' && raw.lastReason ? raw.lastReason : null,
    updatedAt: Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : 0,
  }
}

export function readCloudStatus(filePath) {
  try {
    return normalizeRuntime(JSON.parse(readFileSync(filePath, 'utf8')))
  } catch {
    return null
  }
}

export function writeCloudStatus(filePath, runtime = {}) {
  const next = normalizeRuntime({ ...runtime, updatedAt: runtime?.updatedAt || Date.now() })
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(tmp, filePath)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* tmp never created */ }
    throw error
  }
  return next
}

export function normalizeCloudControl(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {}
  const runtime = obj.runtime && typeof obj.runtime === 'object' ? obj.runtime : null
  const pauseUntil = Number(obj.pauseUntil) > 0 ? Number(obj.pauseUntil) : null
  return {
    paused: obj.paused === true,
    autoReconnect: typeof obj.autoReconnect === 'boolean' ? obj.autoReconnect : null,
    pausedAt: Number(obj.pausedAt) > 0 ? Number(obj.pausedAt) : null,
    pauseUntil,
    reason: typeof obj.reason === 'string' && obj.reason ? obj.reason : null,
    resumeRequestedAt: Number(obj.resumeRequestedAt) > 0 ? Number(obj.resumeRequestedAt) : 0,
    updatedAt: Number(obj.updatedAt) > 0 ? Number(obj.updatedAt) : 0,
    runtime: normalizeRuntime(runtime),
  }
}

export function readCloudControl(filePath) {
  try {
    return normalizeCloudControl(JSON.parse(readFileSync(filePath, 'utf8')))
  } catch {
    return normalizeCloudControl(null)
  }
}

export function writeCloudControl(filePath, patch = {}) {
  const current = readCloudControl(filePath)
  const next = normalizeCloudControl({
    ...current,
    ...patch,
    runtime: patch.runtime !== undefined ? patch.runtime : current.runtime,
  })
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  renameSync(tmp, filePath)
  return next
}
