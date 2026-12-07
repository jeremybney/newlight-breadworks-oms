// Scheduled function: standing orders (the weekly order sheet) -> real orders. (Invoices are made by invoice-orders.ts.)
// Runs every day at 12 PM Eastern (cron fires at 16 and 17 UTC; the code acts only when the Eastern hour is 12).
//   1. FRIDAY: creates next week's orders (Monday through Sunday) from the standing items.
//   2. EVERY DAY: auto-created orders that nobody has edited and that are not invoiced follow later changes to the
//      standing items (quantity change, pause, end date). Orders edited by hand or already invoiced are never touched.
// Then emails Ren and admin@ a summary (Fridays and manual runs always; other days only when something happened).
// A run started by hand ("Run now") at any other time of day does the same work and always emails.
import { Plan, PlanCustomer, PlanProduct, StandingItem, orderDocFor, planStandingOrders } from '../../src/lib/standingOrders'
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
}

/** The whole job for one run date (YYYY-MM-DD, Eastern). Exported so it can be tested with a fake database. */
export async function runStandingOrders(
  db: any, today: string, opts: { createNextWeek: boolean },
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

  return { plan, applied }
}

function summaryMail(r: RunResult, today: string, friday: boolean, manual: boolean) {
  const { plan, applied } = r
  const li = (xs: string[]) => xs.length ? `<ul>${xs.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''
  const zero = plan.create.filter(o => o.zeroPriced.length).map(o => `${o.customerName} ${o.deliveryDate}: no price for ${o.zeroPriced.join(', ')}`)
  const parts: string[] = []
  parts.push(`<p>Standing orders, run for ${today}${manual ? ' (test run)' : ''}.</p>`)
  parts.push(`<p><b>${applied.created}</b> order(s) created, <b>${applied.updated}</b> updated, <b>${applied.cancelled}</b> cancelled, ${plan.unchanged} already correct.</p>`)
  if (zero.length) parts.push(`<p><b>Check prices:</b></p>${li(zero)}`)
  if ((friday || manual) && plan.skipped.length) parts.push(`<p><b>Not created or changed (${plan.skipped.length}):</b></p>${li(plan.skipped.slice(0, 60).map(s => `${s.customerName} ${s.deliveryDate}: ${s.reason}`))}`)
  const subject = friday ? `Standing orders: ${applied.created} orders created for next week` : `Standing orders: ${applied.updated + applied.cancelled} changed`
  return { subject, html: parts.join('\n'), text: parts.join('\n').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') }
}

export const handler = async () => {
  const now = etParts()
  const manual = now.minute > 1
  if (!manual && now.hour !== RUN_HOUR_ET) { console.log(`Skipping - ET hour ${now.hour} is not ${RUN_HOUR_ET}.`); return { statusCode: 200, body: 'Not the run time' } }
  const friday = now.weekday === CREATE_WEEKDAY
  try {
    const result = await runStandingOrders(getAdminDb(), now.date, { createNextWeek: friday })
    const a = result.applied
    const worthEmail = manual || friday || a.updated + a.cancelled + a.created > 0
    if (worthEmail) {
      const m = summaryMail(result, now.date, friday, manual)
      const { Resend } = require('resend')
      const { error } = await new Resend(process.env.RESEND_API_KEY).emails.send({
        from: process.env.KPI_FROM_EMAIL || process.env.SCHRIPPS_FROM_EMAIL || 'Newlight Breadworks <onboarding@resend.dev>',
        to: RECIPIENTS, subject: m.subject, html: m.html, text: m.text,
      })
      if (error) throw new Error(`Resend error: ${error.message}`)
    }
    console.log(`standing-orders: created ${a.created}, updated ${a.updated}, cancelled ${a.cancelled}`)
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
