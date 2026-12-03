'use strict'

const { createHash, createPrivateKey, createPublicKey, sign, verify } = require('node:crypto')

const account = 'pJxxkW'
const bucket = 'newlight-breadworks-oms-oauth-qbo-production'
const prefix = 'sync/v4/production/9341454490241477/invoice-ownership/'
const hash = value => createHash('sha256').update(value).digest('hex')
const canonical = value => value && typeof value === 'object'
  ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
  : JSON.stringify(value)
const validNativeId = value => typeof value === 'string' && /^[1-9]\d{0,17}$/.test(value)
const validDigest = value => /^[a-f0-9]{64}$/.test(value)
const validOrderId = value => typeof value === 'string' && /^[A-Za-z0-9]{20}$/.test(value)
const utc = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
const signedBytes = receipt => Buffer.from('newlight-quickbooks-ownership-v1\n' + canonical(receipt))
const label = value => typeof value === 'string' && /^[A-Za-z0-9._-]{8,100}$/.test(value)

function issuerConfig(settings) {
  if (!settings || settings.mode === 'disabled') return null
  const { mode, issuer, epoch, effectiveAt, staffUids } = settings
  if (mode !== 'shadow' || !label(issuer) || !label(epoch) || !utc(effectiveAt)) {
    throw new Error('OWNERSHIP_CONFIG_INVALID')
  }
  if (!Array.isArray(staffUids) || !staffUids.length
    || !staffUids.every(uid => typeof uid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(uid))) {
    throw new Error('OWNERSHIP_STAFF_INVALID')
  }
  return { issuer, epoch, effectiveAt, staff: new Set(staffUids) }
}

async function ownershipSigningKey(access, send = fetch) {
  const url = 'https://secretmanager.googleapis.com/v1/projects/newlight-breadworks-oms/secrets/NEWLIGHT_OMS_OWNERSHIP_SIGNING_KEY/versions/1:access'
  const response = await send(url, {
    headers: { Authorization: 'Bearer ' + await access() }, redirect: 'error', signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) throw new Error('OWNERSHIP_KEY_UNAVAILABLE')
  const { payload } = await response.json()
  if (typeof payload?.data !== 'string' || payload.data.length > 256) throw new Error('OWNERSHIP_KEY_INVALID')
  const encodedPrivateKey = Buffer.from(payload.data, 'base64').toString('ascii')
  const privateKey = createPrivateKey({ key: Buffer.from(encodedPrivateKey, 'base64'), format: 'der', type: 'pkcs8' })
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('OWNERSHIP_CONFIG_INVALID')
  return privateKey
}

function fromCreate(config, { orderId, customerId, invoice, requestBytes, responseBytes, startedAt, recordedAt }) {
  const invoiceId = String(invoice.invoiceid ?? invoice.id ?? '')
  if (!validOrderId(orderId) || !validNativeId(String(customerId)) || !validNativeId(invoiceId)
    || (invoice.invoiceid != null && invoice.id != null && String(invoice.invoiceid) !== String(invoice.id))
    || String(invoice.customerid) !== String(customerId)
    || (invoice.accountid !== undefined && invoice.accountid !== account)
    || typeof invoice.notes !== 'string' || invoice.notes.split(' | ')[0] !== 'NLB-' + orderId
    || typeof requestBytes !== 'string' || typeof responseBytes !== 'string'
    || !utc(startedAt) || !utc(recordedAt) || startedAt < config.effectiveAt || recordedAt < startedAt) {
    throw new Error('OWNERSHIP_CREATE_EVIDENCE_INVALID')
  }
  const evidence = { createRequestSha256: hash(requestBytes), createResponseSha256: hash(responseBytes) }
  const receipt = {
    schema: 1, issuer: config.issuer, epoch: config.epoch, account, invoiceId,
    customerId: String(customerId), order: 'NLB-' + orderId, createdAt: startedAt, recordedAt,
    evidenceSha256: hash(canonical(evidence)),
  }
  const signature = sign(null, signedBytes(receipt), config.privateKey).toString('base64url')
  return { envelope: { receipt, signature }, evidence }
}

async function publishReceipt(entry, config, access, send = fetch) {
  const { envelope, evidence } = entry
  const id = envelope.receipt.invoiceId
  if (!validNativeId(id) || !validDigest(evidence.createRequestSha256)
    || !validDigest(evidence.createResponseSha256) || envelope.receipt.evidenceSha256 !== hash(canonical(evidence))
    || envelope.receipt.account !== account || envelope.receipt.issuer !== config.issuer
    || envelope.receipt.epoch !== config.epoch || envelope.receipt.createdAt < config.effectiveAt
    || !verify(null, signedBytes(envelope.receipt), createPublicKey(config.privateKey), Buffer.from(envelope.signature, 'base64url'))) {
    throw new Error('OWNERSHIP_JOURNAL_INVALID')
  }
  const key = prefix + id + '.json'
  const headers = { Authorization: 'Bearer ' + await access() }
  const url = 'https://storage.googleapis.com/storage/v1/b/' + bucket + '/o/' + encodeURIComponent(key)
  const options = () => ({ redirect: 'error', signal: AbortSignal.timeout(8000) })
  const params = new URLSearchParams({ uploadType: 'media', ifGenerationMatch: '0', name: key })
  const created = await send('https://storage.googleapis.com/upload/storage/v1/b/' + bucket + '/o?' + params, {
    ...options(), method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(envelope),
  })
  if (!created.ok && created.status !== 412) throw new Error('OWNERSHIP_UPLOAD_HTTP_' + created.status)
  const metadataResponse = await send(url, { ...options(), headers })
  if (!metadataResponse.ok) throw new Error('OWNERSHIP_READBACK_HTTP_' + metadataResponse.status)
  const metadata = await metadataResponse.json()
  if (metadata.bucket !== bucket || metadata.name !== key || !/^[1-9]\d*$/.test(metadata.generation)) {
    throw new Error('OWNERSHIP_METADATA_INVALID')
  }
  const saved = await send(url + '?alt=media&generation=' + metadata.generation, { ...options(), headers })
  if (!saved.ok || canonical(await saved.json()) !== canonical(envelope)) throw new Error('OWNERSHIP_RECEIPT_CONFLICT')
  return metadata.generation
}

module.exports = { fromCreate, issuerConfig, ownershipSigningKey, publishReceipt, validOrderId }
