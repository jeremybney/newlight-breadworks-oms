// Scheduled function: standing orders (the weekly order sheet) -> real orders -> FreshBooks invoices.
// Runs every day at 12 PM Eastern (cron fires at 16 and 17 UTC; the code acts only when the Eastern hour is 12).
//   1. FRIDAY: creates next week's orders (Monday through Sunday) from the standing items.
//   2. EVERY DAY: auto-created orders that nobody has edited and that are not invoiced follow later changes to the
//      standing items (quantity change, pause, end date). Orders edited by hand or already invoiced are never touched.
//   3. EVERY DAY: creates the FreshBooks invoice for auto-created orders that deliver TOMORROW (the day before delivery),
//      using the same invoice route the New Order page uses.
// Then emails Ren and admin@ a summary (Fridays and manual runs always; other days only when something happened).
// A run started by hand ("Run now") at any other time of day does the same work and always emails.
import { Plan, PlanCustomer, PlanProduct, StandingItem, orderDocFor, planStandingOrders, FUEL_SURCHARGE, CC_PERCENT } from '../../src/lib/standingOrders'
import { PRODUCTS as STATIC_PRODUCTS } from '../../src/lib/products'

const RECIPIENTS = ['ren@newlightbread.com', 'admin@newlightbread.com']
const RUN_HOUR_ET = 12
const CREATE_WEEKDAY = 'Fri'

function etParts(d: Date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(d)
  const get = (t: string) => parts.find(p => p.type === t)?.value || ''
  let hour = parseInt(get('hour'), 10); if (hour === 24) hour = 0
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour, minute: parseInt(get('minute'), 10), weekday: get('weekday') }
}
const addDaysIso = (iso: string, n: number) => {
  const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10)
}
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function getAdminDb() {
  const admin = require('firebase-admin')
  if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY!)) })
  return admin.firestore()
}

export interface RunResult {
  plan: Plan
  applied: { created: number; updated: number; cancelled: number }
  invoices: { ok: string[]; failed: { who: string; error: string }[] }
}

/** The whole job for one run date (YYYY-MM-DD, Eastern). Exported so it can be tested with a fake database. */
export async function runStandingOrders(
  db: any, today: string, opts: { createNextWeek: boolean; postInvoice: (body: any) => Promise<{ ok: boolean; invoiceNumber?: string; error?: string }> },
): Promise<RunResult> {
  const tomorrow = addDaysIso(today, 1)
  // sync window: tomorrow through two weeks out. New orders may only be created in next week's Monday-Sunday (Fridays).
  const dates = Array.from({ length: 14 }, (_, i) => addDaysIso(tomorrow, i))
  const nextMon = addDaysIso(today, 3)
  const createDates = new Set(opts.createNextWeek ? Array.from({ length: 7 }, (_, i) => addDaysIso(nextMon, i)) : [])

  const [itemSnap, custSnap, prodSnap, orderSnap] = await Promise.all([
    db.collection('standingOrders').get(),
    db.collection('customers').get(),
    db.collection('products').get(),
    db.collection('orders').where('deliveryDate', 'in', dates).get(),
  ])
  const items: StandingItem[] = itemSnap.docs.map((d: any) => ({ ...d.data(), id: d.id }))
  const customers: PlanCustomer[] = custSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }))
  const products: Record<string, PlanProduct> = {}
  STATIC_PRODUCTS.forEach(p => { products[p.id] = p })
  prodSnap.docs.forEach((d: any) => { products[d.id] = { id: d.id, ...d.data() } })
  const existing = orderSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }))

  const plan = planStandingOrders({ items, customers, products, existing, dates, canCreate: d => createDates.has(d) })

  const applied = { created: 0, updated: 0, cancelled: 0 }
  for (const o of plan.create) {
    await db.collection('orders').add({ ...orderDocFor(o), createdAt: new Date().toISOString(), zapierSent: false })
    applied.created++
  }
  for (const u of plan.update) {
    await db.collection('orders').doc(u.id).update({ items: u.order.items, totalAmount: u.order.totalAmount, standingSig: u.order.sig })
    applied.updated++
  }
  for (const c of plan.cancel) { await db.collection('orders').doc(c.id).update({ status: 'cancelled' }); applied.cancelled++ }

  // FreshBooks invoices for auto-created orders delivering tomorrow
  const invoices: RunResult['invoices'] = { ok: [], failed: [] }
  const tSnap = await db.collection('orders').where('deliveryDate', '==', tomorrow).get()
  const custById = new Map(customers.map(c => [c.id, c]))
  for (const d of tSnap.docs) {
    const o = { id: d.id, ...d.data() } as any
    if (o.source !== 'standing' || o.status === 'cancelled' || o.freshbooksInvoiceId || !(o.items || []).length) continue
    const c: any = custById.get(o.customerId)
    const who = `${o.customerName} (${o.deliveryDate})`
    const fbItems = o.items.map((i: any) => ({ name: i.productName, quantity: i.quantity, unitPrice: i.unitPrice, slicing: i.slicing || '' }))
    if (c?.fuelSurchargeDefault) fbItems.push({ name: 'Fuel Surcharge', quantity: 1, unitPrice: FUEL_SURCHARGE, slicing: '' })
    const r = await opts.postInvoice({
      orderId: o.id, deliveryDate: o.deliveryDate, customerId: o.customerId, customerName: o.customerName,
      customerEmail: c?.email || '', ccSurchargePercent: c?.ccSurchargeDefault ? CC_PERCENT : undefined, items: fbItems,
    })
    if (r.ok) { invoices.ok.push(`${who} #${r.invoiceNumber || ''}`.trim()); await db.collection('orders').doc(o.id).update({ invoiceError: null }) }
    else { invoices.failed.push({ who, error: r.error || 'unknown error' }); await db.collection('orders').doc(o.id).update({ invoiceError: String(r.error || 'unknown error').slice(0, 300) }) }
  }
  return { plan, applied, invoices }
}

function summaryMail(r: RunResult, today: string, friday: boolean, manual: boolean) {
  const { plan, applied, invoices } = r
  const li = (xs: string[]) => xs.length ? `<ul>${xs.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''
  const zero = plan.create.filter(o => o.zeroPriced.length).map(o => `${o.customerName} ${o.deliveryDate}: no price for ${o.zeroPriced.join(', ')}`)
  const parts: string[] = []
  parts.push(`<p>Standing orders, run for ${today}${manual ? ' (test run)' : ''}.</p>`)
  parts.push(`<p><b>${applied.created}</b> order(s) created, <b>${applied.updated}</b> updated, <b>${applied.cancelled}</b> cancelled, ${plan.unchanged} already correct.</p>`)
  if (zero.length) parts.push(`<p><b>Check prices:</b></p>${li(zero)}`)
  if (invoices.ok.length || invoices.failed.length) {
    parts.push(`<p><b>Invoices for tomorrow's deliveries:</b> ${invoices.ok.length} created${invoices.failed.length ? `, <span style="color:#c0392b">${invoices.failed.length} FAILED</span>` : ''}.</p>`)
    if (invoices.failed.length) parts.push(li(invoices.failed.map(f => `${f.who}: ${f.error}`)))
  }
  if ((friday || manual) && plan.skipped.length) parts.push(`<p><b>Not created or changed (${plan.skipped.length}):</b></p>${li(plan.skipped.slice(0, 60).map(s => `${s.customerName} ${s.deliveryDate}: ${s.reason}`))}`)
  const subject = invoices.failed.length ? `Standing orders: ${invoices.failed.length} invoice(s) FAILED`
    : friday ? `Standing orders: ${applied.created} orders created for next week` : `Standing orders: ${applied.updated + applied.cancelled} changed, ${invoices.ok.length} invoiced`
  return { subject, html: parts.join('\n'), text: parts.join('\n').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') }
}

export const handler = async () => {
  const now = etParts()
  const manual = now.minute > 1
  if (!manual && now.hour !== RUN_HOUR_ET) { console.log(`Skipping - ET hour ${now.hour} is not ${RUN_HOUR_ET}.`); return { statusCode: 200, body: 'Not the run time' } }
  const friday = now.weekday === CREATE_WEEKDAY
  const base = (process.env.URL || process.env.SITE_URL || '').replace(/\/$/, '')
  const postInvoice = async (body: any) => {
    try {
      const res = await fetch(`${base}/api/freshbooks/invoice`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const d: any = await res.json().catch(() => ({}))
      return res.ok && d.invoiceNumber ? { ok: true, invoiceNumber: String(d.invoiceNumber) } : { ok: false, error: d.error || `status ${res.status}` }
    } catch (e: any) { return { ok: false, error: e?.message || 'request failed' } }
  }
  try {
    const result = await runStandingOrders(getAdminDb(), now.date, { createNextWeek: friday, postInvoice })
    const a = result.applied
    const worthEmail = manual || friday || a.updated + a.cancelled + a.created > 0 || result.invoices.ok.length > 0 || result.invoices.failed.length > 0
    if (worthEmail) {
      const m = summaryMail(result, now.date, friday, manual)
      const { Resend } = require('resend')
      const { error } = await new Resend(process.env.RESEND_API_KEY).emails.send({
        from: process.env.KPI_FROM_EMAIL || process.env.SCHRIPPS_FROM_EMAIL || 'Newlight Breadworks <onboarding@resend.dev>',
        to: RECIPIENTS, subject: m.subject, html: m.html, text: m.text,
      })
      if (error) throw new Error(`Resend error: ${error.message}`)
    }
    console.log(`standing-orders: created ${a.created}, updated ${a.updated}, cancelled ${a.cancelled}, invoices ${result.invoices.ok.length} ok / ${result.invoices.failed.length} failed`)
    return { statusCode: 200, body: 'ok' }
  } catch (err: any) {
    console.error('standing-orders failed:', err.message, err.stack)
    try {
      const { Resend } = require('resend')
      await new Resend(process.env.RESEND_API_KEY).emails.send({
        from: process.env.KPI_FROM_EMAIL || process.env.SCHRIPPS_FROM_EMAIL || 'Newlight Breadworks <onboarding@resend.dev>',
        to: RECIPIENTS, subject: 'Standing orders FAILED to run', text: `The standing orders job failed: ${err.message}`,
      })
    } catch {}
    return { statusCode: 500, body: 'standing-orders failed, see function log' }
  }
}
