// Scheduled function with two daily safety checks, emailed to Ren and admin@:
//   1. 7 AM ET, Mon-Sat: PRODUCTION CHECK for today's production (tomorrow's deliveries; Sunday + Monday on Saturdays).
//      Emails only when an ordered item would be missing from the Shape Sheet (see src/lib/productCheck.ts).
//   2. Wednesday 6 PM ET: FINI CHECK. Emails when there is no Fini order for this Friday's delivery. Once per week.
// The cron fires at four UTC hours to cover EDT/EST; the code only acts when the Eastern-time hour matches.
// A run started by hand ("Run now") always runs both checks and ALWAYS sends a short status email, so you can test it.
//
// READ-ONLY on orders and products. It writes one small record per Fini alert (collection "opsAlerts") so it never repeats.
import { checkProduction, CheckIssue } from '../../src/lib/productCheck'
import { deliveryDatesFor } from '../../src/lib/labor'
import { PRODUCTS as STATIC_PRODUCTS } from '../../src/lib/products'

const RECIPIENTS = ['ren@newlightbread.com', 'admin@newlightbread.com']
const PRODUCTION_CHECK_HOUR_ET = 7
const PRODUCTION_CHECK_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const FINI_ALERT_HOUR_ET = 18
const FINI_ALERT_DAY = 'Wed'
const FINI_NAME = /\bfini\b/i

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

async function loadOrders(db: any, dates: string[]) {
  const snap = await db.collection('orders').where('deliveryDate', 'in', dates).get()
  return snap.docs.map((d: any) => ({ id: d.id, ...d.data() }))
}

export async function productionCheck(db: any, productionDate: string): Promise<{ dates: string[]; issues: CheckIssue[]; orderCount: number }> {
  const dates = deliveryDatesFor(productionDate)
  const [orders, prodSnap] = await Promise.all([loadOrders(db, dates), db.collection('products').get()])
  const fs: Record<string, any> = {}
  prodSnap.docs.forEach((d: any) => { fs[d.id] = { id: d.id, ...d.data() } })
  // Same product list rule as the app: Firestore products (plus the built-in list when Firestore is incomplete). Inactive ones count as inactive.
  const getProduct = (id: string) => fs[id] || (prodSnap.size >= STATIC_PRODUCTS.length ? undefined : STATIC_PRODUCTS.find(p => p.id === id))
  return { dates, issues: checkProduction(orders, getProduct), orderCount: orders.filter((o: any) => o.status !== 'cancelled').length }
}

export async function finiCheck(db: any, friday: string): Promise<{ found: boolean; count: number }> {
  const orders = await loadOrders(db, [friday])
  const mine = orders.filter((o: any) => o.status !== 'cancelled' && FINI_NAME.test(o.customerName || '') && (o.items || []).some((i: any) => i.quantity > 0))
  return { found: mine.length > 0, count: mine.length }
}

function issuesHtml(issues: CheckIssue[]) {
  return issues.map(i => `<li><b>${esc(i.productName)}</b> (${i.qty}) for ${esc(i.customers.join(', '))}<br><span style="color:#7a6040">${esc(i.reason)}</span></li>`).join('')
}

export const handler = async () => {
  const now = etParts()
  const manual = now.minute > 1
  const doProduction = manual || (now.hour === PRODUCTION_CHECK_HOUR_ET && PRODUCTION_CHECK_DAYS.includes(now.weekday))
  const doFini = manual || (now.hour === FINI_ALERT_HOUR_ET && now.weekday === FINI_ALERT_DAY)
  if (!doProduction && !doFini) { console.log(`Skipping - ET ${now.weekday} ${now.hour}:00 is not a check time.`); return { statusCode: 200, body: 'Not a check time' } }

  const mails: { subject: string; html: string; text: string }[] = []
  try {
    const db = getAdminDb()
    if (doProduction) {
      const r = await productionCheck(db, now.date)
      const range = r.dates.join(' & ')
      if (r.issues.length) {
        mails.push({
          subject: `Production check: ${r.issues.length} item${r.issues.length > 1 ? 's' : ''} missing from the Shape Sheet`,
          html: `<p>Orders for ${range} include items that will <b>not</b> appear on the Shape Sheet:</p><ul>${issuesHtml(r.issues)}</ul><p>Fix the product in Products (or the order) before shaping starts.</p>`,
          text: `Orders for ${range} include items that will not appear on the Shape Sheet:\n` + r.issues.map(i => `- ${i.productName} (${i.qty}) for ${i.customers.join(', ')}: ${i.reason}`).join('\n'),
        })
      } else if (manual) {
        mails.push({ subject: 'Production check: OK (test run)', html: `<p>Production check for deliveries ${range}: all ${r.orderCount} orders' items are on the Shape Sheet or are known exceptions.</p>`, text: `Production check for deliveries ${range}: OK (${r.orderCount} orders).` })
      }
    }
    if (doFini) {
      // Wednesday -> this Friday. (A manual run on another day checks the coming Friday.)
      const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(now.weekday)
      const friday = addDaysIso(now.date, (5 - dow + 7) % 7)
      const ref = db.collection('opsAlerts').doc(`fini-${friday}`)
      const already = (await ref.get()).exists
      const f = await finiCheck(db, friday)
      if (!f.found && !already) {
        mails.push({
          subject: `Fini: no order entered for Friday ${friday}`,
          html: `<p>There is no Fini order for delivery on <b>Friday ${friday}</b>. Production for it is Thursday. Enter it in the OMS if one is coming.</p>`,
          text: `There is no Fini order for delivery on Friday ${friday}. Enter it in the OMS if one is coming.`,
        })
        if (!manual) await ref.set({ sentAt: new Date().toISOString() })
      } else if (manual) {
        mails.push({ subject: `Fini check: ${f.found ? 'order entered' : 'already alerted'} for ${friday} (test run)`, html: `<p>Fini delivery ${friday}: ${f.found ? `${f.count} order(s) entered.` : 'no order, alert already sent this week.'}</p>`, text: `Fini delivery ${friday}: ${f.found ? f.count + ' order(s) entered' : 'no order, alert already sent'}.` })
      }
    }
    if (mails.length) {
      const { Resend } = require('resend')
      const resend = new Resend(process.env.RESEND_API_KEY)
      for (const m of mails) {
        const { error } = await resend.emails.send({
          from: process.env.KPI_FROM_EMAIL || process.env.SCHRIPPS_FROM_EMAIL || 'Newlight Breadworks <onboarding@resend.dev>',
          to: RECIPIENTS, subject: m.subject, html: m.html, text: m.text,
        })
        if (error) throw new Error(`Resend error: ${error.message}`)
      }
    }
    console.log(`ops-alerts: ${mails.length ? mails.map(m => m.subject).join(' | ') : 'all clear, nothing sent'}`)
    return { statusCode: 200, body: `Sent ${mails.length}` }
  } catch (err: any) {
    console.error('ops-alerts failed:', err.message, err.stack)
    return { statusCode: 500, body: 'ops-alerts failed, see function log' }
  }
}
