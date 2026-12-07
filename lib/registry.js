import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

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
        name: accessory.displayName,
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
      device.name = accessory.displayName
    } else {
      device.names[switchNumber] = accessory.displayName
    }
    if (context.ip) device.ip = context.ip
    if (context.lanKey) device.lanKey = context.lanKey
    if (context.channelCount) device.channels = context.channelCount
  }
  return [...byId.values()]
}

export function mergeCloudDevice(local, cloud) {
  return {
    ...local,
    name: cloud.name || local.name,
    uiid: cloud.extra?.uiid || local.uiid,
    model: cloud.productModel || local.model,
    lanKey: cloud.devicekey || local.lanKey,
    apiKey: cloud.apikey || local.apiKey,
    firmware: cloud.params?.fwVersion || local.firmware,
    ip: local.ip || null,
    channels: local.channels,
    names: local.names || {},
    outlets: local.outlets || [],
  }
}
