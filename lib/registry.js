import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { kindOf } from './kinds.js'

const HAP_VALID_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]*[\p{L}\p{N}])?$/u

export function sanitizeHapName(raw, fallback = 'Switch') {
  const cleanFallback = HAP_VALID_NAME.test(String(fallback || '')) ? String(fallback) : 'Switch'
  const text = String(raw ?? '')
    .replace(/[^\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
  return HAP_VALID_NAME.test(text) ? text : cleanFallback
}

export function defaultRegistryPath(storagePath) {
  const base = storagePath || join(homedir(), '.homebridge')
  const modern = join(base, 'ewelink-reach', 'registry.json')
  const legacy = join(base, 'ewelink-local', 'registry.json')
  if (!existsSync(modern) && existsSync(legacy)) return legacy
  return modern
}

export function defaultCachePath(storagePath, bridgeUsername) {
  const base = storagePath || join(homedir(), '.homebridge')
  if (bridgeUsername) {
    const clean = String(bridgeUsername).replace(/[^A-Fa-f0-9]/g, '').toUpperCase()
    if (clean) {
      const childPath = join(base, 'accessories', `cachedAccessories.${clean}`)
      if (existsSync(childPath)) return childPath
    }
  }
  const mainPath = join(base, 'accessories', 'cachedAccessories')
  if (existsSync(mainPath)) return mainPath
  return join(base, 'accessories', 'cachedAccessories.0EEDEF1CE18A')
}

export function loadRegistry(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed?.devices) ? parsed.devices : []
  } catch {
    // A torn/corrupt registry must never crash boot: keep the evidence next to
    // it and return [] so the platform falls back to the accessory cache.
    try {
      renameSync(path, `${path}.corrupt-${Date.now()}`)
    } catch { /* best effort: the next atomic save replaces it anyway */ }
    return []
  }
}

// Atomic: write a private temp file, then rename over the target, so a crash
// mid-write can never leave a truncated file (same pattern as cloud-control.js).
function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* tmp never created */ }
    throw error
  }
}

export function saveRegistry(path, devices) {
  writeJsonAtomic(path, { devices })
}

export function defaultMotionDeadlinesPath(storagePath) {
  const base = storagePath || join(homedir(), '.homebridge')
  return join(base, 'ewelink-reach', 'motion-deadlines.json')
}

// Frigate motion auto-off deadlines, `{ "<camera>": <epoch ms> }`, with optional runtime
// metadata `{ "<camera>": { lastMotionAt, suppressUntilMs, suppressReason } }` for the UI.
// A missing or torn file is "no deadlines": the controller falls back to a full timeout for ON lights.
export function loadMotionState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const src = parsed?.deadlines
    const deadlines = {}
    if (src && typeof src === 'object' && !Array.isArray(src)) {
      for (const [camera, ms] of Object.entries(src)) {
        if (Number.isFinite(Number(ms)) && Number(ms) > 0) deadlines[camera] = Number(ms)
      }
    }
    const rawMeta = parsed?.meta
    const meta = {}
    if (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
      for (const [camera, info] of Object.entries(rawMeta)) {
        if (!info || typeof info !== 'object' || Array.isArray(info)) continue
        const clean = {}
        if (Number.isFinite(Number(info.lastMotionAt)) && Number(info.lastMotionAt) > 0) {
          clean.lastMotionAt = Number(info.lastMotionAt)
        }
        if (Number.isFinite(Number(info.suppressUntilMs)) && Number(info.suppressUntilMs) > 0) {
          clean.suppressUntilMs = Number(info.suppressUntilMs)
        }
        if (typeof info.suppressReason === 'string' && info.suppressReason) {
          clean.suppressReason = info.suppressReason
        }
        if (Object.keys(clean).length > 0) meta[camera] = clean
      }
    }
    return { deadlines, meta }
  } catch {
    return { deadlines: {}, meta: {} }
  }
}

export function loadMotionDeadlines(path) {
  return loadMotionState(path).deadlines
}

export function saveMotionDeadlines(path, deadlines, meta = null) {
  const payload = meta && typeof meta === 'object' && Object.keys(meta).length > 0
    ? { deadlines, meta }
    : { deadlines }
  writeJsonAtomic(path, payload)
}

// Physical channel count per eWeLink uiid, copied verbatim from the reference
// table in bwp91/homebridge-ewelink lib/utils/constants.js (`supportedDevices`,
// Ref: CoolKit UIIDProtocol.md). The cloud reports 4 `switches` entries even on
// 1-gang and 3-gang units, so its list length cannot be trusted for a new device.
export const UIID_CHANNELS = Object.freeze({
  // 4-channel
  4: 4, 9: 4, 31: 4, 34: 4, 41: 4, 77: 4, 78: 4, 84: 4, 130: 4, 141: 4, 163: 4, 212: 4, 290: 4, 262: 4, 4256: 4, 20004: 4,
  // 3-channel
  3: 3, 8: 3, 30: 3, 83: 3, 114: 3, 140: 3, 162: 3, 211: 3, 3256: 3, 7030: 3,
  // 2-channel
  2: 2, 7: 2, 29: 2, 82: 2, 113: 2, 126: 2, 139: 2, 161: 2, 165: 2, 210: 2, 275: 2, 278: 2, 289: 2, 2256: 2, 7029: 2, 7040: 2,
  // single channel / sensors / lights / covers / bridges (counted as 1 by the reference table)
  1: 1, 5: 1, 6: 1, 11: 1, 14: 1, 15: 1, 17: 1, 18: 1, 19: 1, 22: 1, 24: 1, 25: 1, 27: 1, 28: 1,
  32: 1, 33: 1, 36: 1, 44: 1, 52: 1, 57: 1, 59: 1, 66: 1, 67: 1, 81: 1, 87: 1, 91: 1, 98: 1,
  102: 1, 103: 1, 104: 1, 107: 1, 112: 1, 127: 1, 128: 1, 242: 1, 133: 1, 135: 1, 136: 1, 137:
  1, 138: 1, 154: 1, 160: 1, 168: 1, 173: 1, 174: 1, 177: 1, 181: 1, 182: 1, 190: 1, 191: 1,
  195: 1, 209: 1, 216: 1, 225: 1, 228: 1, 226: 1, 243: 1, 258: 1, 268: 1, 276: 1, 277: 1, 283:
  1, 294: 1, 266: 1, 1000: 1, 1009: 1, 1256: 1, 1257: 1, 1258: 1, 1514: 1, 1770: 1, 1771: 1,
  2026: 1, 3026: 1, 3258: 1, 4026: 1, 5000: 1, 5026: 1, 7000: 1, 7039: 1, 7002: 1, 7003: 1,
  7004: 1, 7005: 1, 7006: 1, 7034: 1, 7009: 1, 7010: 1, 7014: 1, 7016: 1, 7017: 1, 7019: 1,
  7027: 1, 7028: 1, 7032: 1, 7033: 1, 7038: 1, 7047: 1, 7048: 1, 7049: 1, 7050: 1, 7051: 1,
  7052: 1, 7054: 1, 7055: 1, 7056: 1, 7057: 1, 20001: 1, 20006: 1,
})

// Known uiid -> channel count; null for a uiid the reference table does not list.
// Only uiids this plugin drives as multi-channel (kinds.js MULTI) expose more
// than one accessory; every other known uiid is a single accessory (platform.js
// registers `kindOf(uiid) === 'multi' ? channels : 1`), so it counts as 1 here.
export function channelsForUiid(uiid) {
  const count = UIID_CHANNELS[Number(uiid)]
  if (!Number.isInteger(count) || count < 1) return null
  return kindOf(Number(uiid)) === 'multi' ? count : 1
}

// One row per physical device, taken from the bridge cache an existing eWeLink
// plugin already wrote. Device keys remain local on disk and are never logged.
export function importFromAccessoryCache(cachePath) {
  let accessories
  try {
    accessories = JSON.parse(readFileSync(cachePath, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  if (!Array.isArray(accessories)) return []

  const byId = new Map()
  for (const accessory of accessories) {
    const context = accessory.context || {}
    if (!context.eweDeviceId) continue
    let device = byId.get(context.eweDeviceId)
    if (!device) {
      device = {
        deviceId: context.eweDeviceId,
        name: sanitizeHapName(accessory.displayName, context.eweDeviceId),
        uiid: context.eweUIID,
        model: context.eweModel || '',
        ip: context.ip || null,
        lanKey: context.lanKey || null,
        apiKey: context.eweApiKey || null,
        firmware: context.firmware || null,
        channels: context.channelCount || 1,
        names: {},
        outlets: [],
      }
      byId.set(context.eweDeviceId, device)
    }
    const switchNumber = String(context.switchNumber ?? 'X')
    if (switchNumber === 'X' || switchNumber === '0') {
      device.name = sanitizeHapName(accessory.displayName, context.eweDeviceId)
    } else {
      device.names[switchNumber] = sanitizeHapName(accessory.displayName, `${device.name} ${switchNumber}`)
    }
    if (context.ip) device.ip = context.ip
    if (context.lanKey) device.lanKey = context.lanKey
    if (context.channelCount) device.channels = context.channelCount
  }
  return [...byId.values()]
}

export function mergeCloudDevice(local, cloud) {
  // An existing multi-channel device is never changed: Apple Home accessory
  // UUID seeds (`${deviceId}SW${index}`) must stay identical for cached accessories.
  let channels = local.channels
  if (!(channels > 1)) {
    const known = channelsForUiid(cloud.extra?.uiid || local.uiid)
    if (known !== null) {
      channels = Math.max(channels || 1, known)
    } else {
      const cloudChannels = Array.isArray(cloud.params?.switches) ? cloud.params.switches.length : 0
      channels = Math.max(channels || 1, cloudChannels || 1)
    }
  }
  const cleanNames = {}
  for (const [k, v] of Object.entries(local.names || {})) {
    cleanNames[k] = sanitizeHapName(v, `Switch ${k}`)
  }
  const outlets = Array.isArray(local.outlets) ? [...local.outlets] : []
  if (Array.isArray(cloud.params?.switches)) {
    for (const entry of cloud.params.switches) {
      if (Number.isInteger(entry?.outlet) && (entry.switch === 'on' || entry.switch === 'off')) {
        outlets[entry.outlet] = entry.switch
      }
    }
  } else if (cloud.params?.switch === 'on' || cloud.params?.switch === 'off') {
    outlets[0] = cloud.params.switch
  }
  const cloudOnline = typeof cloud.online === 'boolean'
    ? cloud.online
    : (typeof local.cloudOnline === 'boolean' ? local.cloudOnline : undefined)
  const online = typeof cloud.online === 'boolean'
    ? (cloud.online || local.lanOnline === true)
    : (typeof local.online === 'boolean' ? local.online : undefined)
  const iconType = Number.isInteger(cloud.tags?.deviceIconType)
    ? cloud.tags.deviceIconType
    : (Number.isInteger(local.iconType) ? local.iconType : undefined)
  const workMode = Number.isInteger(cloud.params?.workMode)
    ? cloud.params.workMode
    : (Number.isInteger(local.workMode) ? local.workMode : undefined)
  return {
    ...local,
    name: sanitizeHapName(cloud.name || local.name, local.deviceId || cloud.deviceid || 'Switch'),
    uiid: cloud.extra?.uiid || local.uiid,
    model: cloud.productModel || local.model,
    lanKey: cloud.devicekey || local.lanKey,
    apiKey: cloud.apikey || local.apiKey,
    firmware: cloud.params?.fwVersion || local.firmware,
    ip: local.ip || null,
    channels,
    names: cleanNames,
    outlets,
    ...(iconType !== undefined ? { iconType } : {}),
    ...(workMode !== undefined ? { workMode } : {}),
    ...(typeof cloudOnline === 'boolean' ? { cloudOnline } : {}),
    ...(typeof online === 'boolean' ? { online } : {}),
  }
}
