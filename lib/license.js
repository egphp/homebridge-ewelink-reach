import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// The paid month is local. A failed renewal or a cancel does not cut the
// month already paid. The signature is produced only by the grant functions,
// so a hand-edited paidUntil or lifetime flag does not authorize a command.
// Nothing here phones home.

const GRANT_KEY = createHmac('sha256', 'thabit-offline-grant').update('v1').digest()

export function defaultLicensePath() {
  return join(homedir(), '.homebridge', 'thabit-license.json')
}

export function endOfMonth(from = new Date()) {
  return new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1))
}

function canonical(license) {
  return JSON.stringify({
    cancelAtPeriodEnd: license?.cancelAtPeriodEnd === true,
    lifetime: license?.lifetime === true,
    paidUntil: license?.paidUntil || null,
  })
}

function sign(body) {
  return createHmac('sha256', GRANT_KEY).update(body).digest('base64url')
}

function seal(license) {
  const body = canonical(license)
  return {
    cancelAtPeriodEnd: license.cancelAtPeriodEnd === true,
    lifetime: license.lifetime === true,
    paidUntil: license.paidUntil || null,
    sig: sign(body),
  }
}

export function verifyGrant(license) {
  if (!license || typeof license.sig !== 'string') return false
  const expect = sign(canonical(license))
  const left = Buffer.from(license.sig)
  const right = Buffer.from(expect)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function trusted(license) {
  return verifyGrant(license) ? license : null
}

export function grantMonth(license, from = new Date()) {
  const prior = trusted(license)
  const current = prior?.paidUntil ? new Date(prior.paidUntil) : null
  const start = current && current > from ? current : from
  const paidUntil = new Date(Date.UTC(
    start.getUTCFullYear(),
    start.getUTCMonth() + 1,
    start.getUTCDate(),
    start.getUTCHours(),
    start.getUTCMinutes(),
    start.getUTCSeconds(),
  ))
  return seal({
    lifetime: prior?.lifetime === true,
    paidUntil: paidUntil.toISOString(),
    cancelAtPeriodEnd: false,
  })
}

export function grantLifetime(license = {}) {
  const prior = trusted(license)
  return seal({
    lifetime: true,
    paidUntil: prior?.paidUntil || null,
    cancelAtPeriodEnd: false,
  })
}

export function applyPaymobEvent(license, event, now = new Date()) {
  const type = event?.trigger_type
  if (type === 'Successful Transaction' || type === 'Subscription Created') {
    return grantMonth(license, now)
  }
  const prior = trusted(license)
  if (!prior) {
    return seal({ lifetime: false, paidUntil: null, cancelAtPeriodEnd: false })
  }
  const cancel = type === 'canceled' || type === 'suspended'
  return seal({
    lifetime: prior.lifetime === true,
    paidUntil: prior.paidUntil || null,
    cancelAtPeriodEnd: cancel ? true : prior.cancelAtPeriodEnd === true,
  })
}

export function controlAllowed(license, now = new Date()) {
  if (!verifyGrant(license)) return false
  if (license.lifetime === true) return true
  if (!license.paidUntil) return false
  return new Date(license.paidUntil) > now
}

export function readLicense(path) {
  if (!path) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}
