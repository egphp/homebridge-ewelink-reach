// How a device wants its LAN body shaped. The stock plugin's whitelist is not
// the list of devices that speak this protocol.
const SCM = new Set([77, 78, 81, 107, 112, 138, 160, 191, 209, 264])
const MULTI = new Set([
  2, 3, 4, 7, 8, 9, 29, 30, 31, 41, 82, 83, 84,
  113, 114, 126, 139, 140, 141, 161, 162, 163, 165,
  210, 211, 212,
])
const MOTION = new Set([7002, 2026, 7016])
// Non-switch cloud bridges/hubs (e.g. ZigBee Bridge / ZBBridge-P) that must
// never be exposed as fake Switch accessories in Apple Home.
const HUB = new Set([66, 168])

export function kindOf(uiid) {
  if (HUB.has(uiid)) return 'hub'
  if (MOTION.has(uiid)) return 'motion'
  if (MULTI.has(uiid)) return 'multi'
  if (SCM.has(uiid)) return 'scm'
  return 'single'
}

export function channelCount(device) {
  const count = Number(device.channels) || 1
  return kindOf(device.uiid) === 'multi' ? count : 1
}
