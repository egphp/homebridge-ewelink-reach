// Complete eWeLink / Sonoff UIID taxonomy & capability map.
// Preserves 100% backward-compatible classifications for all existing cached
// switches, multi-gang relays, motion sensors, and hubs while adding full
// support for dimmers, CCT/RGB lights, iFan, covers/motors, thermostats,
// environmental/security sensors, wireless buttons, and power-metering plugs.

const SCM = new Set([77, 78, 81, 107, 112, 138, 160, 182, 190, 191, 209, 226, 264, 276])

const MULTI = new Set([
  2, 3, 4, 7, 8, 9, 29, 30, 31, 41, 82, 83, 84,
  113, 114, 126, 139, 140, 141, 161, 162, 163, 165,
  210, 211, 212, 275, 278, 289, 290, 2256, 3256, 4256, 7029, 7030, 7040, 20004,
])

const MOTION = new Set([2026, 7002, 7016, 7034])

// Non-switch cloud bridges/hubs (Zigbee Bridge / ZBBridge-P / ZBBridge-U / RF Bridge hub)
// that must never be exposed as fake Switch accessories in Apple Home.
const HUB = new Set([28, 66, 98, 168, 243])

const DIMMER = new Set([36, 44, 57, 1256])
const LIGHT_CCT = new Set([52, 103, 135, 1257, 7008])
const LIGHT_RGB = new Set([22, 33, 59, 104, 136, 137, 173, 1258, 3258, 7009])
const FAN = new Set([34])
const COVER = new Set([11, 67, 91, 216, 258, 1514, 7006, 7015])
const THERMOSTAT = new Set([15, 127, 133, 181, 195, 7017])
const SENSOR_TH = new Set([18, 1770, 1771, 7014, 7038])
const SENSOR_CONTACT = new Set([102, 154, 3026, 7003])
const SENSOR_LEAK = new Set([4026, 7019])
const SENSOR_SMOKE = new Set([5026, 7005])
const REMOTE_BUTTON = new Set([1000, 1009, 2000, 7000, 7004])

// UIIDs that report real-time electrical power (W), voltage (V), current (A), or energy (kWh).
const POWER_TELEMETRY_UIIDS = new Set([
  5, 32, 126, 165, 181, 182, 190, 226, 276, 289, 290,
])

export const SIMULATION_ROLES = Object.freeze([
  'switch',
  'light',
  'outlet',
  'fan',
  'valve',
  'garage',
  'lock',
  'blind',
])

export function kindOf(uiid, device = null) {
  const id = Number(uiid)
  if (HUB.has(id)) return 'hub'
  if (MOTION.has(id)) return 'motion'
  // DUALR3 (uiid 126 / 165) in workMode === 2 operates as a calibrated motor/cover
  if ((id === 126 || id === 165) && Number(device?.workMode) === 2) return 'cover'
  if (MULTI.has(id)) return 'multi'
  if (SCM.has(id)) return 'scm'
  if (DIMMER.has(id)) return 'dimmer'
  if (LIGHT_CCT.has(id)) return 'light_cct'
  if (LIGHT_RGB.has(id)) return 'light_rgb'
  if (FAN.has(id)) return 'fan'
  if (COVER.has(id)) return 'cover'
  if (THERMOSTAT.has(id)) return 'thermostat'
  if (SENSOR_TH.has(id)) return 'sensor_th'
  if (SENSOR_CONTACT.has(id)) return 'sensor_contact'
  if (SENSOR_LEAK.has(id)) return 'sensor_leak'
  if (SENSOR_SMOKE.has(id)) return 'sensor_smoke'
  if (REMOTE_BUTTON.has(id)) return 'remote_button'
  return 'single'
}

export function isSensorOnlyKind(kind) {
  return kind === 'motion'
    || kind === 'sensor_th'
    || kind === 'sensor_contact'
    || kind === 'sensor_leak'
    || kind === 'sensor_smoke'
    || kind === 'remote_button'
}

export function isRelayKind(kind) {
  return kind === 'single' || kind === 'scm' || kind === 'multi'
}

export function hasPowerTelemetryUiid(uiid) {
  return POWER_TELEMETRY_UIIDS.has(Number(uiid))
}

export function channelCount(device) {
  const count = Number(device?.channels) || 1
  return kindOf(device?.uiid, device) === 'multi' ? count : 1
}
