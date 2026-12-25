import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

// Asymmetric Ed25519 public key for eWeLink Reach v3 offline license grants.
// The corresponding private signing key exists ONLY on egphp.com servers.
// Hand-editing paidUntil, offlineUntil, lifetime, keyHash, or bridgeId breaks verification.
export const DEFAULT_LICENSE_API = 'https://egphp.com/account/api/ewelink-license.php'
export const DEFAULT_CHECKOUT_URL = 'https://egphp.com/account/checkout.php?plan=ewelink-reach-pro'
export const DEFAULT_ANNUAL_CHECKOUT_URL = 'https://egphp.com/account/checkout.php?plan=ewelink-reach-pro-year'

export const DEFAULT_PUBLIC_KEY_PEM = Object.freeze([
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAnXRR5jlhJhgRo+qQkQMFsnRmg/f8AEHhw1YmmOxgw0w=',
  '-----END PUBLIC KEY-----',
].join('\n'))

const DEFAULT_PUBLIC_KEY = Object.freeze(createPublicKey(DEFAULT_PUBLIC_KEY_PEM))
const PROCESS_CAPABILITY_SECRET = randomBytes(32)
const CLOCK_SKEW_GRACE_MS = 5 * 60 * 1000
const CAPABILITY_TTL_MS = 5000
const LICENSE_KEY_PATTERN = /^REACH-(?:OWN|LIFE|PRO|TRIAL)-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/

export function defaultLicensePath(storagePath) {
  const base = storagePath || join(homedir(), '.homebridge')
  return join(base, 'ewelink-reach', 'license.json')
}

export function defaultBridgeIdPath(storagePath) {
  const base = storagePath || join(homedir(), '.homebridge')
  return join(base, 'ewelink-reach', 'bridge-id.json')
}

// Crash-safe write: a half-written license.json / bridge-id.json would read back as
// "no grant" and lock the user out, so every write goes tmp file -> rename.
function writeFileAtomic(path, text, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, text, { mode })
    chmodSync(tmp, mode)
    renameSync(tmp, path)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw error
  }
}

// The bridge id is persisted once per bridge (keyed by the child-bridge username) so a
// hostname change can never silently invalidate a grant that was bound to the old id.
export function readPersistedBridgeId(path, bridgeUser = '') {
  if (!path) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const id = parsed?.ids?.[String(bridgeUser || '')]
    return typeof id === 'string' && /^HB-[A-F0-9]{24}$/.test(id) ? id : null
  } catch {
    return null
  }
}

export function persistBridgeId(path, bridgeUser, bridgeId) {
  if (!path || !bridgeId) return false
  let ids = {}
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed?.ids && typeof parsed === 'object' && typeof parsed.ids === 'object') ids = { ...parsed.ids }
  } catch { /* first run or unreadable: start fresh */ }
  ids[String(bridgeUser || '')] = String(bridgeId)
  writeFileAtomic(path, JSON.stringify({ ids, savedAt: new Date().toISOString() }, null, 2))
  return true
}

export function isValidLicenseKeyFormat(licenseKey) {
  return LICENSE_KEY_PATTERN.test(String(licenseKey || '').trim().toUpperCase())
}

export function isTrialLicenseKey(licenseKey) {
  return /^REACH-TRIAL-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/.test(
    String(licenseKey || '').trim().toUpperCase(),
  )
}

export function keyHashOf(licenseKey) {
  return createHash('sha256')
    .update(String(licenseKey || '').trim().toUpperCase(), 'utf8')
    .digest('hex')
    .slice(0, 16)
}

export function canonicalGrant(grant) {
  return JSON.stringify({
    bridgeId: String(grant?.bridgeId || ''),
    cancelAtPeriodEnd: grant?.cancelAtPeriodEnd === true,
    issuedAt: String(grant?.issuedAt || ''),
    keyHash: String(grant?.keyHash || ''),
    lifetime: grant?.lifetime === true,
    offlineUntil: String(grant?.offlineUntil || ''),
    paidUntil: grant?.paidUntil ? String(grant.paidUntil) : null,
    plan: String(grant?.plan || 'none'),
    v: 3,
  })
}

export function verifyGrant(grant, options = {}) {
  if (!grant || typeof grant !== 'object') return false
  if (grant.v !== 3 || typeof grant.sig !== 'string' || !grant.sig) return false
  if (!grant.bridgeId || grant.bridgeId === '*' || !grant.keyHash || !grant.offlineUntil) {
    return false
  }
  if (options.strict) {
    if (!options.expectedKeyHash || !options.expectedBridgeId) return false
  }
  if (options.expectedKeyHash && grant.keyHash !== options.expectedKeyHash) return false
  if (options.expectedBridgeId && grant.bridgeId !== options.expectedBridgeId) return false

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

  const offlineUntilMs = Date.parse(grant.offlineUntil)
  if (!Number.isFinite(offlineUntilMs)) return false

  // Anti-clock-rollback guard: compare system clock against issuedAt, persisted highWaterMs, and disk mtimeMs.
  let effectiveNowMs = now instanceof Date ? now.getTime() : Number(now)
  if (!Number.isFinite(effectiveNowMs)) return false

  const issuedMs = Date.parse(grant.issuedAt || '')
  if (Number.isFinite(issuedMs) && effectiveNowMs + CLOCK_SKEW_GRACE_MS < issuedMs) {
    effectiveNowMs = issuedMs
  }
  for (const floor of [Number(options.highWaterMs || 0), Number(options.diskMtimeMs || 0)]) {
    if (Number.isFinite(floor) && floor > effectiveNowMs + CLOCK_SKEW_GRACE_MS) {
      effectiveNowMs = floor
    }
  }

  // Bounded offline lease applies to ALL grants (including lifetime) so revoked/chargebacked grants expire.
  if (offlineUntilMs <= effectiveNowMs) return false

  if (grant.lifetime === true) return true
  if (!grant.paidUntil) return false

  const paidUntilMs = Date.parse(grant.paidUntil)
  if (!Number.isFinite(paidUntilMs)) return false

  return paidUntilMs > effectiveNowMs
}

// Free Core capability token: allows out-of-the-box local LAN + Cloud device control
// without requiring a Reach Pro license key or making any network call to egphp.com.
export function authorizeCoreCommand(deviceId) {
  if (!deviceId) return null
  const ts = Date.now()
  const tier = 'core'
  const sig = 'free-core'
  const mac = createHmac('sha256', PROCESS_CAPABILITY_SECRET)
    .update(`${ts}:${deviceId}:${tier}:${sig}`)
    .digest()
  return Object.freeze({ ts, deviceId: String(deviceId), tier, sig, mac })
}

// Reach Pro capability token: cryptographically gated by an Ed25519 v3 signed grant.
export function authorizeCommand(grant, deviceId, now = new Date(), options = {}) {
  if (!deviceId || !controlAllowed(grant, now, { ...options, strict: true })) {
    return null
  }
  const ts = Date.now()
  const tier = 'pro'
  const mac = createHmac('sha256', PROCESS_CAPABILITY_SECRET)
    .update(`${ts}:${deviceId}:${tier}:${grant.sig}`)
    .digest()
  return Object.freeze({ ts, deviceId: String(deviceId), tier, sig: grant.sig, mac })
}

export function verifyCapability(capability, deviceId, options = {}) {
  if (!capability || typeof capability !== 'object') return false
  if (capability.deviceId !== String(deviceId) || !Buffer.isBuffer(capability.mac)) return false
  const tier = capability.tier === 'core' ? 'core' : 'pro'
  if (options.requirePro === true && tier !== 'pro') return false
  if (Math.abs(Date.now() - Number(capability.ts)) > CAPABILITY_TTL_MS) return false
  const expected = createHmac('sha256', PROCESS_CAPABILITY_SECRET)
    .update(`${capability.ts}:${capability.deviceId}:${tier}:${capability.sig}`)
    .digest()
  if (expected.length !== capability.mac.length) return false
  return timingSafeEqual(expected, capability.mac)
}

// `state` tells the callers WHY there is no grant, because the answers differ:
//   'ok'         a grant is present
//   'absent'     no license.json (ENOENT) - a genuinely fresh install
//   'purged'     an explicit purge envelope ({ grant: null, purgedAt }) - server revoked it
//   'unreadable' the file exists but cannot be read or parsed (torn write, EACCES, junk):
//                nobody may conclude "no license" from that, e.g. freeze a bridge id
export function readLicenseEnvelope(path) {
  if (!path) return { grant: null, highWaterMs: 0, state: 'absent' }
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return { grant: null, highWaterMs: 0, state: error?.code === 'ENOENT' ? 'absent' : 'unreadable' }
  }
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { grant: null, highWaterMs: 0, state: 'unreadable' }
    }
    if ('grant' in parsed) {
      const grant = parsed.grant && typeof parsed.grant === 'object' ? parsed.grant : null
      const explicitPurge = grant === null && parsed.grant === null && typeof parsed.purgedAt === 'string'
      return {
        grant,
        highWaterMs: Number(parsed.highWaterMs) || 0,
        state: grant ? 'ok' : (explicitPurge ? 'purged' : 'unreadable'),
      }
    }
    return { grant: parsed, highWaterMs: 0, state: 'ok' }
  } catch {
    return { grant: null, highWaterMs: 0, state: 'unreadable' }
  }
}

export function saveLicenseEnvelope(path, grant, highWaterMs = Date.now()) {
  if (!path || !grant) return
  const payload = {
    grant,
    highWaterMs: Number(highWaterMs) || Date.now(),
    savedAt: new Date().toISOString(),
  }
  writeFileAtomic(path, JSON.stringify(payload, null, 2))
}

export function purgeLicenseEnvelope(path, highWaterMs = Date.now()) {
  if (!path) return
  try {
    writeFileAtomic(
      path,
      JSON.stringify({ grant: null, highWaterMs: Math.max(Number(highWaterMs) || 0, Date.now()), purgedAt: new Date().toISOString() }, null, 2),
    )
  } catch {
    try { rmSync(path, { force: true }) } catch { /* ignore */ }
  }
}

// Privacy & Homebridge Verified Compliance:
// Sends strictly { action: 'verify', licenseKey, bridgeId, version } — zero eWeLink
// credentials/username, zero device counts, and zero smart-home activity events.
export async function syncLicense(options = {}) {
  const {
    licenseKey,
    bridgeId,
    version = '1.1.0',
    apiUrl = DEFAULT_LICENSE_API,
    publicKeyPem,
    fetchImpl = globalThis.fetch,
  } = options

  const key = String(licenseKey || '').trim().toUpperCase()
  if (!isValidLicenseKeyFormat(key)) {
    return { ok: false, revoked: true, reason: key ? 'invalid_key_format' : 'missing_key', grant: null }
  }
  if (!bridgeId || bridgeId === '*') {
    return { ok: false, revoked: false, reason: 'missing_bridge_id', grant: null }
  }

  let response
  try {
    response = await fetchImpl(apiUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        action: 'verify',
        licenseKey: key,
        bridgeId: String(bridgeId),
        version: String(version || '1.1.0'),
      }),
      signal: AbortSignal.timeout(8000),
    })
  } catch (error) {
    // Genuine network/DNS outage: keep valid offline lease untouched.
    return { ok: false, revoked: false, reason: error?.message || 'network_error', grant: null }
  }

  const data = await response.json().catch(() => null)
  const explicitRevoke = data?.revoked === true
    || (data?.ok === true && data?.active === false)
  const authRejected = !explicitRevoke && (response.status === 401 || response.status === 403)

  if (explicitRevoke) {
    return {
      ok: false,
      active: false,
      revoked: true,
      reason: data?.error || data?.status || `http_${response.status}`,
      grant: null,
      checkoutUrl: data?.checkoutUrl || DEFAULT_CHECKOUT_URL,
      annualCheckoutUrl: data?.annualCheckoutUrl || DEFAULT_ANNUAL_CHECKOUT_URL,
    }
  }

  if (!response.ok || !data?.ok || !data.grant) {
    return {
      ok: false,
      revoked: false,
      authRejected,
      reason: data?.error || `http_${response.status}`,
      grant: null,
      checkoutUrl: data?.checkoutUrl || DEFAULT_CHECKOUT_URL,
      annualCheckoutUrl: data?.annualCheckoutUrl || DEFAULT_ANNUAL_CHECKOUT_URL,
    }
  }

  const valid = verifyGrant(data.grant, {
    strict: true,
    publicKeyPem,
    expectedKeyHash: keyHashOf(key),
    expectedBridgeId: bridgeId,
  })
  if (!valid) {
    return { ok: false, revoked: false, reason: 'invalid_signature', grant: null }
  }

  return {
    ok: true,
    active: true,
    revoked: false,
    status: data.status || 'active',
    grant: data.grant,
    serverTime: data.serverTime || null,
    checkoutUrl: data.checkoutUrl || DEFAULT_CHECKOUT_URL,
    annualCheckoutUrl: data.annualCheckoutUrl || DEFAULT_ANNUAL_CHECKOUT_URL,
  }
}

// One-click 14-day hardware-bound Reach Pro trial (zero email, zero card, zero tracking).
export async function startTrialLicense(options = {}) {
  const {
    bridgeId,
    version = '1.1.0',
    apiUrl = DEFAULT_LICENSE_API,
    publicKeyPem,
    fetchImpl = globalThis.fetch,
  } = options

  const cleanBridgeId = String(bridgeId || '').trim().toUpperCase()
  if (!/^HB-[A-F0-9]{24}$/.test(cleanBridgeId)) {
    return { ok: false, active: false, reason: 'missing_or_invalid_bridge_id', grant: null }
  }

  let response
  try {
    response = await fetchImpl(apiUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        action: 'start_trial',
        bridgeId: cleanBridgeId,
        version: String(version || '1.1.0'),
      }),
      signal: AbortSignal.timeout(8000),
    })
  } catch (error) {
    return { ok: false, active: false, reason: error?.message || 'network_error', grant: null }
  }

  const data = await response.json().catch(() => null)
  if (!response.ok || !data?.ok) {
    return {
      ok: false,
      active: false,
      reason: data?.error || `http_${response.status}`,
      grant: null,
      checkoutUrl: data?.checkoutUrl || DEFAULT_CHECKOUT_URL,
      annualCheckoutUrl: data?.annualCheckoutUrl || DEFAULT_ANNUAL_CHECKOUT_URL,
    }
  }

  if (data.active === false || data.trialExpired === true || !data.grant) {
    return {
      ok: true,
      active: false,
      trialExpired: true,
      licenseKey: data.licenseKey || null,
      paidUntil: data.paidUntil || null,
      grant: null,
      checkoutUrl: data.checkoutUrl || DEFAULT_CHECKOUT_URL,
      annualCheckoutUrl: data.annualCheckoutUrl || DEFAULT_ANNUAL_CHECKOUT_URL,
    }
  }

  const key = String(data.licenseKey || '').trim().toUpperCase()
  if (!isValidLicenseKeyFormat(key)) {
    return { ok: false, active: false, reason: 'invalid_trial_key_format', grant: null }
  }

  const valid = verifyGrant(data.grant, {
    strict: true,
    publicKeyPem,
    expectedKeyHash: keyHashOf(key),
    expectedBridgeId: cleanBridgeId,
  })
  if (!valid) {
    return { ok: false, active: false, reason: 'invalid_signature', grant: null }
  }

  return {
    ok: true,
    active: true,
    trialExpired: false,
    status: 'trial',
    licenseKey: key,
    paidUntil: data.paidUntil || data.grant.paidUntil || null,
    grant: data.grant,
    checkoutUrl: data.checkoutUrl || DEFAULT_CHECKOUT_URL,
    annualCheckoutUrl: data.annualCheckoutUrl || DEFAULT_ANNUAL_CHECKOUT_URL,
  }
}
