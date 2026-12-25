// Zero-dependency color & temperature conversion utilities for eWeLink RGB/CCT
// lights across Apple Home (HAP), Matter 1.3, and Scrypted.

export function clamp(val, min, max) {
  const num = Number(val)
  if (!Number.isFinite(num)) return min
  return Math.min(max, Math.max(min, num))
}

export function hsvToRgb(h, s, v) {
  const hue = ((Number(h) || 0) % 360 + 360) % 360
  const sat = clamp(s, 0, 100) / 100
  const val = clamp(v, 0, 100) / 100

  const c = val * sat
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1))
  const m = val - c
  let r1 = 0
  let g1 = 0
  let b1 = 0

  if (hue < 60) [r1, g1, b1] = [c, x, 0]
  else if (hue < 120) [r1, g1, b1] = [x, c, 0]
  else if (hue < 180) [r1, g1, b1] = [0, c, x]
  else if (hue < 240) [r1, g1, b1] = [0, x, c]
  else if (hue < 300) [r1, g1, b1] = [x, 0, c]
  else [r1, g1, b1] = [c, 0, x]

  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  }
}

export function rgbToHsv(r, g, b) {
  const rn = clamp(r, 0, 255) / 255
  const gn = clamp(g, 0, 255) / 255
  const bn = clamp(b, 0, 255) / 255

  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const d = max - min
  let h = 0
  if (d > 0) {
    if (max === rn) h = 60 * (((gn - bn) / d) % 6)
    else if (max === gn) h = 60 * ((bn - rn) / d + 2)
    else h = 60 * ((rn - gn) / d + 4)
  }
  if (h < 0) h += 360
  const s = max === 0 ? 0 : (d / max) * 100
  const v = max * 100
  return {
    h: Math.round(h),
    s: Math.round(s),
    v: Math.round(v),
  }
}

// HAP & Matter ColorTemperature use Mireds (typically 140 cool .. 500 warm).
// eWeLink CCT bulbs use `ct` 0..255 (or 0..100 on some models), where higher = cooler.
export function miredsToEwelinkCt(mireds, maxCt = 255) {
  const m = clamp(mireds, 140, 500)
  // 140 mireds (coolest) -> maxCt, 500 mireds (warmest) -> 0
  const ratio = (500 - m) / (500 - 140)
  return Math.round(clamp(ratio * maxCt, 0, maxCt))
}

export function ewelinkCtToMireds(ct, maxCt = 255) {
  const c = clamp(ct, 0, maxCt)
  const ratio = maxCt > 0 ? c / maxCt : 0.5
  return Math.round(500 - ratio * (500 - 140))
}

// Matter LevelControl uses 1..254 (0/1 = 1%, 254 = 100%).
export function percentToMatterLevel(pct) {
  const p = clamp(pct, 0, 100)
  if (p <= 0) return 1
  return Math.round(clamp((p / 100) * 254, 1, 254))
}

export function matterLevelToPercent(level) {
  const l = clamp(level, 0, 254)
  return Math.round(clamp((l / 254) * 100, 1, 100))
}

// Matter Hue uses 0..254 (0..360 deg), Saturation uses 0..254 (0..100%).
export function hueDegToMatter(deg) {
  return Math.round(clamp((clamp(deg, 0, 360) / 360) * 254, 0, 254))
}

export function matterToHueDeg(val) {
  return Math.round(clamp((clamp(val, 0, 254) / 254) * 360, 0, 360))
}

export function satPctToMatter(pct) {
  return Math.round(clamp((clamp(pct, 0, 100) / 100) * 254, 0, 254))
}

export function matterToSatPct(val) {
  return Math.round(clamp((clamp(val, 0, 254) / 254) * 100, 0, 100))
}
