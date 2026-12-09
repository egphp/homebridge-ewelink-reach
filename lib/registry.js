import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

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
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return Array.isArray(parsed.devices) ? parsed.devices : []
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

export function saveRegistry(path, devices) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, JSON.stringify({ devices }, null, 2), { mode: 0o600 })
  chmodSync(path, 0o600)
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
  const cloudChannels = Array.isArray(cloud.params?.switches) ? cloud.params.switches.length : 0
  const channels = local.channels && local.channels > 1
    ? local.channels
    : Math.max(local.channels || 1, cloudChannels || 1)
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
    ...(typeof cloudOnline === 'boolean' ? { cloudOnline } : {}),
    ...(typeof online === 'boolean' ? { online } : {}),
  }
}
