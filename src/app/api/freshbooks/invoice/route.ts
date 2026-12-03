import { NextRequest, NextResponse } from 'next/server'
import { getClientById, createInvoice } from '@/lib/freshbooks'
import { getValidAccessToken } from '@/lib/freshbooks-tokens'

const { fromCreate, issuerConfig, ownershipSigningKey, publishReceipt, validOrderId } = require('@/lib/qbo-ownership.cjs')

// Lazily initialise the Admin SDK so it only runs server-side.
// Same approach as freshbooks-tokens.ts — the regular client SDK is unreliable
// when called from a server route with no logged-in browser session attached,
// and can throw "Failed to get document because the client is offline."
function getAdminDb() {
  const admin = require('firebase-admin')

  if (!admin.apps.length) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY!)
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    })
  }

  return { admin, db: admin.firestore() }
}

export async function POST(request: NextRequest) {
  let shadow = false
  try {
    const body = await request.json()
    const { orderId, deliveryDate, customerId, customerName, items, ccSurchargePercent } = body

    console.log('FreshBooks invoice request:', { orderId, customerId, customerName, itemCount: items?.length })

    if (!orderId || !customerName || !items?.length) {
      return NextResponse.json({
        error: `Missing fields: orderId=${orderId}, customerName=${customerName}, items=${items?.length}`
      }, { status: 400 })
    }

    if (!customerId) {
      return NextResponse.json({
        error: `No customerId provided for "${customerName}" — cannot look up their FreshBooks record.`
      }, { status: 400 })
    }

    const { admin, db } = getAdminDb()
    // The Admin SDK reads server-only settings and a pinned Secret Manager key version.
    const settings = (await db.collection('freshbooksOwnershipConfig').doc('production').get()).data()
    shadow = Boolean(settings && settings.mode !== 'disabled')
    const config = issuerConfig(settings)
    if (config) {
      if (!validOrderId(orderId)) return NextResponse.json({ error: 'Invalid order ID' }, { status: 400 })
      const bearer = request.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1]
      const user = bearer ? await admin.auth().verifyIdToken(bearer, true).catch(() => null) : null
      if (!user) return NextResponse.json({ error: 'Sign in to create an invoice' }, { status: 401 })
      // The browser-editable role and order documents are not authorization sources.
      if (!config.staff.has(user.uid)) {
        return NextResponse.json({ error: 'Invoicing access required' }, { status: 403 })
      }
      config.privateKey = await ownershipSigningKey(() => googleAccess(admin))
    }

    // Look up the customer directly from Firestore via the Admin SDK — the live record edited on the Customers page
    const customerSnap = await db.collection('customers').doc(customerId).get()
    const customer = customerSnap.exists ? customerSnap.data() : null

    if (!customer?.freshbooksId) {
      return NextResponse.json({
        error: `No FreshBooks ID set for "${customerName}". Add it on their Customer page under FreshBooks ID.`
      }, { status: 400 })
    }

    const accessToken = await getValidAccessToken()
    console.log(`Using FreshBooks Client ID ${customer.freshbooksId} for ${customerName}`)

    // Verify client exists in FreshBooks using their Client ID directly
    const clientId = await getClientById(accessToken, customer.freshbooksId)
    console.log('Verified Client ID:', clientId)

    const orderRef = db.collection('orders').doc(orderId)
    const journalRef = config ? db.collection('freshbooksInvoiceCreateJournal').doc(orderId) : null

    // Reserve before the native POST. A timeout or interrupted response leaves a durable pending entry.
    if (journalRef) {
      const prior = await db.runTransaction(async (transaction: any) => {
        const existing = (await transaction.get(orderRef)).data()
        const journal = (await transaction.get(journalRef)).data()
        if (!existing || existing.status !== 'confirmed' || existing.customerId !== customerId || existing.deliveryDate !== deliveryDate) {
          throw new Error('ORDER_IDENTITY_CONFLICT')
        }
        if (journal?.state === 'confirmed' && journal.invoiceId === existing.freshbooksInvoiceId) return journal
        if (journal) throw new Error('FRESHBOOKS_CREATE_REQUIRES_RECONCILIATION')
        if (existing.freshbooksInvoiceId) {
          return { invoiceId: existing.freshbooksInvoiceId, invoiceNumber: existing.freshbooksInvoiceNumber }
        }
        transaction.create(journalRef, { state: 'pending', createdAt: new Date().toISOString(), customerId: String(clientId) })
        return null
      })
      if (prior) {
        if (prior.entry && prior.publication !== 'verified') await publish(journalRef, prior.entry, config, admin)
        return NextResponse.json({ success: true, invoiceId: prior.invoiceId, invoiceNumber: prior.invoiceNumber })
      }
    }

    const { invoiceId, invoiceNumber, evidence } = await createInvoice(accessToken, {
      clientId,
      orderId,
      deliveryDate,
      customerName,
      invoiceEmail: customer.invoiceEmail || undefined,
      ccSurchargePercent,
      items: items.map((item: any) => ({
        name: item.name,
        quantity: item.quantity,
        unit_cost: item.unitPrice,
        slicing: item.slicing,
      })),
    }, Boolean(config))

    const orderUpdate = { freshbooksInvoiceId: invoiceId, freshbooksInvoiceNumber: invoiceNumber }
    if (journalRef) {
      let entry = null
      try {
        if (evidence) entry = fromCreate(config, { ...evidence, orderId, customerId: clientId })
      } catch {
        console.warn('OWNERSHIP_CREATE_EVIDENCE_INVALID', { invoiceId })
      }
      const batch = db.batch()
      batch.update(orderRef, orderUpdate)
      batch.update(journalRef, {
        state: 'confirmed', invoiceId, invoiceNumber, entry,
        publication: entry ? 'pending' : 'held',
      })
      await batch.commit()
      if (entry) await publish(journalRef, entry, config, admin)
    } else {
      await orderRef.update(orderUpdate)
    }

    return NextResponse.json({ success: true, invoiceId, invoiceNumber })
  } catch (err: any) {
    if (shadow) {
      const code = ['ORDER_IDENTITY_CONFLICT', 'FRESHBOOKS_CREATE_REQUIRES_RECONCILIATION'].includes(err.message)
        ? err.message : 'FRESHBOOKS_CREATE_FAILED_OR_UNCERTAIN'
      console.warn(code)
      return NextResponse.json({ error: code }, { status: 409 })
    }
    console.error('FreshBooks invoice error:', err.message, err.stack)
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

async function publish(journalRef: any, entry: any, config: any, admin: any) {
  try {
    const generation = await publishReceipt(entry, config, () => googleAccess(admin))
    await journalRef.update({ publication: 'verified', generation })
  } catch {
    // The native create succeeded. Retain the signed receipt for recovery and do not resubmit.
    console.warn('OWNERSHIP_PUBLICATION_PENDING', { invoiceId: entry.envelope.receipt.invoiceId })
  }
}

async function googleAccess(admin: any) {
  const token = await admin.app().options.credential.getAccessToken()
  return token.access_token
}
