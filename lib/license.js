import {
  createHash,
  createPublicKey,
  verify as cryptoVerify,
} from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

// Asymmetric Ed25519 public key for eWeLink Reach offline license grants.
// The corresponding private signing key exists ONLY on egphp.com servers.
// Hand-editing paidUntil, lifetime, or bridgeId breaks signature verification.
export const DEFAULT_LICENSE_API = 'https://egphp.com/account/api/ewelink-license.php'
export const DEFAULT_CHECKOUT_URL = 'https://egphp.com/account/checkout.php?plan=ewelink-reach-pro'

export const DEFAULT_PUBLIC_KEY_PEM = Object.freeze([
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAnXRR5jlhJhgRo+qQkQMFsnRmg/f8AEHhw1YmmOxgw0w=',
  '-----END PUBLIC KEY-----',
].join('\n'))

const DEFAULT_PUBLIC_KEY = Object.freeze(createPublicKey(DEFAULT_PUBLIC_KEY_PEM))
const CLOCK_SKEW_GRACE_MS = 5 * 60 * 1000

export function defaultLicensePath(storagePath) {
  const base = storagePath || join(homedir(), '.homebridge')
  return join(base, 'ewelink-reach', 'license.json')
}

export function keyHashOf(licenseKey) {
  return createHash('sha256')
    .update(String(licenseKey || '').trim().toUpperCase(), 'utf8')
    .digest('hex')
    .slice(0, 16)
}

export function canonicalGrant(grant) {
  return JSON.stringify({
    bridgeId: String(grant?.bridgeId || '*'),
    cancelAtPeriodEnd: grant?.cancelAtPeriodEnd === true,
    issuedAt: String(grant?.issuedAt || ''),
    keyHash: String(grant?.keyHash || ''),
    lifetime: grant?.lifetime === true,
    paidUntil: grant?.paidUntil ? String(grant.paidUntil) : null,
    plan: String(grant?.plan || 'none'),
    v: 2,
  })
}

export function verifyGrant(grant, options = {}) {
  if (!grant || typeof grant !== 'object') return false
  if (grant.v !== 2 || typeof grant.sig !== 'string' || !grant.sig) return false
  if (options.expectedKeyHash && grant.keyHash !== options.expectedKeyHash) return false
  if (
    options.expectedBridgeId
    && grant.bridgeId
    && grant.bridgeId !== '*'
    && grant.bridgeId !== options.expectedBridgeId
  ) {
    return false
  }
  try {
    const publicKey = options.publicKeyPem
      ? createPublicKey(options.publicKeyPem)
      : DEFAULT_PUBLIC_KEY
    const sig = Buffer.from(grant.sig, 'base64url')
    if (sig.length !== 64) return false
    return cryptoVerify(null, Buffer.from(canonicalGrant(grant), 'utf8'), publicKey, sig)
  } catch {
    return false
  }
}

export function controlAllowed(grant, now = new Date(), options = {}) {
  if (!verifyGrant(grant, options)) return false
  if (grant.lifetime === true) return true
  if (!grant.paidUntil) return false

  const paidUntilMs = Date.parse(grant.paidUntil)
  if (!Number.isFinite(paidUntilMs)) return false

  // Anti-clock-rollback guard: use the highest trusted timestamp observed.
  let effectiveNowMs = now instanceof Date ? now.getTime() : Number(now)
  const issuedMs = Date.parse(grant.issuedAt || '')
  if (Number.isFinite(issuedMs) && effectiveNowMs + CLOCK_SKEW_GRACE_MS < issuedMs) {
    effectiveNowMs = issuedMs
  }
  const highWaterMs = Number(options.highWaterMs || 0)
  if (Number.isFinite(highWaterMs) && highWaterMs > effectiveNowMs + CLOCK_SKEW_GRACE_MS) {
    effectiveNowMs = highWaterMs
  }

  return paidUntilMs > effectiveNowMs
}

export function readLicense(path) {
  if (!path) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed && typeof parsed === 'object') {
      if (parsed.grant && typeof parsed.grant === 'object') return parsed.grant
      return parsed
    }
    return null
  } catch {
    return null
  }
}

export function readLicenseEnvelope(path) {
  if (!path) return { grant: null, highWaterMs: 0 }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return { grant: null, highWaterMs: 0 }
    if (parsed.grant && typeof parsed.grant === 'object') {
      return {
        grant: parsed.grant,
        highWaterMs: Number(parsed.highWaterMs) || 0,
      }
    }
    return { grant: parsed, highWaterMs: 0 }
  } catch {
    return { grant: null, highWaterMs: 0 }
  }
}

export function saveLicenseEnvelope(path, grant, highWaterMs = Date.now()) {
  if (!path || !grant) return
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const payload = {
    grant,
    highWaterMs: Math.max(Number(highWaterMs) || 0, Date.now()),
    savedAt: new Date().toISOString(),
  }
  writeFileSync(path, JSON.stringify(payload, null, 2), { mode: 0o600 })
  chmodSync(path, 0o600)
}

export async function syncLicense(options = {}) {
  const {
    licenseKey,
    bridgeId = '*',
    bridgeName = 'Homebridge',
    username = '',
    version = '1.0.0',
    lanUp = true,
    cloudUp = false,
    deviceCount = 0,
    pinnedIps = 0,
    events = [],
    apiUrl = DEFAULT_LICENSE_API,
    publicKeyPem,
    fetchImpl = globalThis.fetch,
  } = options

  const key = String(licenseKey || '').trim().toUpperCase()
  if (!key) {
    return { ok: false, reason: 'missing_key', grant: null }
  }

  const response = await fetchImpl(apiUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      action: 'verify',
      licenseKey: key,
      bridgeId,
      bridgeName,
      username,
      version,
      lanUp: Boolean(lanUp),
      cloudUp: Boolean(cloudUp),
      deviceCount: Number(deviceCount) || 0,
      pinnedIps: Number(pinnedIps) || 0,
      events: Array.isArray(events) ? events.slice(0, 5) : [],
    }),
    signal: AbortSignal.timeout(8000),
  })

  const data = await response.json().catch(() => null)
  if (!response.ok || !data?.ok || !data.grant) {
    return {
      ok: false,
      reason: data?.error || `http_${response.status}`,
      grant: null,
      checkoutUrl: data?.checkoutUrl || DEFAULT_CHECKOUT_URL,
    }
  }

  const valid = verifyGrant(data.grant, {
    publicKeyPem,
    expectedKeyHash: keyHashOf(key),
    expectedBridgeId: bridgeId,
  })
  if (!valid) {
    return { ok: false, reason: 'invalid_signature', grant: null }
  }

  return {
    ok: true,
    active: Boolean(data.active),
    status: data.status || 'unknown',
    grant: data.grant,
    serverTime: data.serverTime || null,
    checkoutUrl: data.checkoutUrl || DEFAULT_CHECKOUT_URL,
  }
}
