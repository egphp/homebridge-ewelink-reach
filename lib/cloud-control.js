import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function defaultCloudControlPath(storagePath) {
  const base = storagePath || join(homedir(), '.homebridge')
  return join(base, 'ewelink-reach', 'cloud-control.json')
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
    runtime: runtime ? {
      cloudUp: runtime.cloudUp === true,
      paused: runtime.paused === true,
      autoReconnect: runtime.autoReconnect !== false,
      hasCredentials: runtime.hasCredentials !== false,
      lastReason: typeof runtime.lastReason === 'string' && runtime.lastReason ? runtime.lastReason : null,
      updatedAt: Number(runtime.updatedAt) > 0 ? Number(runtime.updatedAt) : 0,
    } : null,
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
