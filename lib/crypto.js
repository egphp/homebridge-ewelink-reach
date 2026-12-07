import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto'

export function deriveKey(deviceKey) {
  return createHash('md5').update(Buffer.from(deviceKey, 'utf8')).digest()
}

export function seal(deviceKey, params) {
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-128-cbc', deriveKey(deviceKey), iv)
  const data = Buffer.concat([
    cipher.update(JSON.stringify(params), 'utf8'),
    cipher.final(),
  ]).toString('base64')
  return { data, iv: iv.toString('base64') }
}

export function openSeal(deviceKey, data, iv) {
  const decipher = createDecipheriv(
    'aes-128-cbc',
    deriveKey(deviceKey),
    Buffer.from(iv, 'base64'),
  )
  const text = Buffer.concat([
    decipher.update(Buffer.from(data, 'base64')),
    decipher.final(),
  ]).toString('utf8').replace(/"\s*=\s*"/g, '":"').replace(/[\u0000-\u001F]+$/g, '')
  return JSON.parse(text)
}
