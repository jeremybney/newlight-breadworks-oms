// Scheduled function: creates the FreshBooks invoice for every order that is due, whichever way the order was entered
// (New Order page, recurring, emailed PO, standing order).
// An order is due at 12:00 AM Eastern on the day before delivery (Monday deliveries: 12:00 AM Saturday, with Sunday's).
// Runs at 12:05 AM Eastern, and again at 12:20 and 12:35 AM for anything left over (cron fires at 4 and 5 UTC; the code
// acts only when the Eastern hour is 0).
// Each run stops starting new invoices after TIME_BUDGET_MS so it always finishes inside the function's time limit.
// Orders it did not reach are left for the next run, and are listed in the email as "not reached yet".
// Orders entered after their due moment are invoiced right when they are entered (by the page); this job catches the rest
// and retries failures every night until the delivery date. It never invoices an order twice (freshbooksInvoiceId).
// Emailed-PO orders are invoiced only while poImportSettings/main.invoicesEnabled is true, as before.
// DRY RUN: until poImportSettings/main.invoiceJobLive is set to true the job only emails what it WOULD create.
// Orders marked invoicedManually (invoice made by hand in FreshBooks) are always skipped.
// A run started by hand ("Run now") at any other time does the same work and always emails a short result.
import { invoiceBodyForOrder, isInvoiceDue } from '../../src/lib/invoicing'
import { automationIdToken } from '../../src/lib/invoiceAuth'

const RECIPIENTS = ['ren@newlightbread.com', 'admin@newlightbread.com']
const RUN_HOUR_ET = 0
const TIME_BUDGET_MS = 18_000      // scheduled functions are cut off at about 30 s; stop starting new invoices well before that
const CRON_MINUTES = [5, 20, 35]   // minutes past the hour the schedule fires (give or take a few seconds)

function etParts(d: Date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d)
  const get = (t: string) => parts.find(p => p.type === t)?.value || ''
  let hour = parseInt(get('hour'), 10); if (hour === 24) hour = 0
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour, minute: parseInt(get('minute'), 10) }
}
const addDaysIso = (iso: string, n: number) => {
  const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10)
}
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function getAdmin() {
  const admin = require('firebase-admin')
  if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY!)) })
  return admin
}

export interface InvoiceRun {
  ok: string[]
  failed: { who: string; error: string }[]
  skipped: string[]
  dryRun: boolean
  wouldCreate: string[]
  deferred: string[]   // due orders not reached before the time budget ran out; the next run picks them up
}

/** Invoices every due order. `postInvoice` calls the FreshBooks route (injected so it can be tested). */
export async function runInvoiceOrders(
  db: any, today: string,
  postInvoice: (body: any) => Promise<{ ok: boolean; invoiceNumber?: string; error?: string }>,
  opts: { budgetMs?: number; now?: () => number; log?: (msg: string) => void } = {},
): Promise<InvoiceRun> {
  const budgetMs = opts.budgetMs ?? TIME_BUDGET_MS
  const clock = opts.now ?? Date.now
  const log = opts.log ?? (() => {})
  const started = clock()
  // delivery dates from today through 4 days out cover every date that can be due (Sat 12 AM covers Sun and Mon)
  const dates = Array.from({ length: 5 }, (_, i) => addDaysIso(today, i))
  const [orderSnap, custSnap, setSnap] = await Promise.all([
    db.collection('orders').where('deliveryDate', 'in', dates).get(),
    db.collection('customers').get(),
    db.collection('poImportSettings').doc('main').get(),
  ])
  const invoicesEnabled = setSnap.exists && setSnap.data()?.invoicesEnabled === true
  const live = setSnap.exists && setSnap.data()?.invoiceJobLive === true
  const customers = new Map<string, any>(custSnap.docs.map((d: any) => [d.id, d.data()]))
  const run: InvoiceRun = { ok: [], failed: [], skipped: [], dryRun: !live, wouldCreate: [], deferred: [] }

  const due = orderSnap.docs
    .map((d: any) => ({ id: d.id, ...d.data() }))
    .filter((o: any) => o.status === 'confirmed' && !o.freshbooksInvoiceId && !o.invoicedManually && (o.items || []).length && isInvoiceDue(o.deliveryDate, today))
    .sort((a: any, b: any) => a.deliveryDate.localeCompare(b.deliveryDate) || String(a.customerName).localeCompare(String(b.customerName)))

  for (const o of due) {
    const who = `${o.customerName} (${o.deliveryDate})`
    if (o.source === 'email' && !invoicesEnabled) { run.skipped.push(`${who}: emailed order, invoice creation is switched off`); continue }
    if (!(o.totalAmount > 0) && !(o.items || []).some((i: any) => i.unitPrice > 0)) { run.skipped.push(`${who}: no prices on the order`); continue }
    if (!live) { run.wouldCreate.push(who); continue }
    if (clock() - started > budgetMs) { run.deferred.push(who); continue }
    const r = await postInvoice(invoiceBodyForOrder(o, customers.get(o.customerId)))
    if (r.ok) {
      run.ok.push(`${who} #${r.invoiceNumber || ''}`.trim())
      log(`created ${who} #${r.invoiceNumber || ''}`)
      await db.collection('orders').doc(o.id).update({ invoiceError: null })
    } else {
      const msg = String(r.error || 'unknown error').slice(0, 300)
      run.failed.push({ who, error: msg })
      log(`FAILED ${who}: ${msg}`)
      await db.collection('orders').doc(o.id).update({ invoiceError: msg })
    }
  }
  if (run.deferred.length) log(`time budget used up: ${run.deferred.length} order(s) left for the next run`)
  return run
}

function mail(run: InvoiceRun, today: string, manual: boolean) {
  const li = (xs: string[]) => (xs.length ? `<ul>${xs.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '')
  if (run.dryRun) {
    const html = [
      `<p><b>DRY RUN for ${today}${manual ? ' (test run)' : ''} - nothing was created.</b></p>`,
      `<p>These <b>${run.wouldCreate.length}</b> invoices would be created. Check them against FreshBooks. If one already has an invoice, open it on Edit Orders and click "Invoiced manually".</p>`,
      li(run.wouldCreate),
      run.skipped.length ? `<p><b>Skipped:</b></p>${li(run.skipped)}` : '',
      `<p>To switch the job on, set invoiceJobLive to true in Firestore, poImportSettings, main.</p>`,
    ].join('\n')
    return { subject: `Invoices DRY RUN: ${run.wouldCreate.length} would be created`, html, text: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') }
  }
  const html = [
    `<p>Invoices run for ${today}${manual ? ' (test run)' : ''}: <b>${run.ok.length}</b> created${run.failed.length ? `, <span style="color:#c0392b"><b>${run.failed.length} FAILED</b></span>` : ''}.</p>`,
    run.failed.length ? `<p><b>Failed (will retry tonight):</b></p>${li(run.failed.map(f => `${f.who}: ${f.error}`))}` : '',
    run.ok.length ? `<p><b>Created:</b></p>${li(run.ok)}` : '',
    run.deferred.length ? `<p><b>Not reached yet (the next run at 12:20 or 12:35 AM will do these):</b></p>${li(run.deferred)}` : '',
    run.skipped.length ? `<p><b>Skipped:</b></p>${li(run.skipped)}` : '',
  ].join('\n')
  const subject = run.failed.length ? `Invoices: ${run.failed.length} FAILED, ${run.ok.length} created` : `Invoices: ${run.ok.length} created`
  return { subject, html, text: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') }
}

export const handler = async () => {
  const now = etParts()
  // The schedule fires at :05, :20 and :35; a run started by hand ("Run now") at any other minute is a manual run.
  const manual = !CRON_MINUTES.some(m => Math.abs(now.minute - m) <= 3)
  if (!manual && now.hour !== RUN_HOUR_ET) { console.log(`Skipping - ET hour ${now.hour} is not ${RUN_HOUR_ET}.`); return { statusCode: 200, body: 'Not the run time' } }
  const base = (process.env.URL || process.env.SITE_URL || '').replace(/\/$/, '')
  const admin = getAdmin()
  let tokenPromise: Promise<string> | null = null // signs in once per run, and only when invoices are really being created
  const postInvoice = async (body: any) => {
    try {
      tokenPromise = tokenPromise || automationIdToken(admin, process.env.NEXT_PUBLIC_FIREBASE_API_KEY)
      const idToken = await tokenPromise
      const res = await fetch(`${base}/api/freshbooks/invoice`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` }, body: JSON.stringify(body) })
      const d: any = await res.json().catch(() => ({}))
      return res.ok && d.invoiceNumber ? { ok: true, invoiceNumber: String(d.invoiceNumber) } : { ok: false, error: d.error || `status ${res.status}` }
    } catch (e: any) { return { ok: false, error: e?.message || 'request failed' } }
  }
  try {
    console.log(`invoice-orders: starting${manual ? ' (manual run)' : ''} for ${now.date}`)
    const run = await runInvoiceOrders(admin.firestore(), now.date, postInvoice, { log: m => console.log(`invoice-orders: ${m}`) })
    if (manual || run.ok.length || run.failed.length || run.wouldCreate.length || run.deferred.length) {
      const m = mail(run, now.date, manual)
      const { Resend } = require('resend')
      const { error } = await new Resend(process.env.RESEND_API_KEY).emails.send({
        from: process.env.KPI_FROM_EMAIL || process.env.SCHRIPPS_FROM_EMAIL || 'Newlight Breadworks <onboarding@resend.dev>',
        to: RECIPIENTS, subject: m.subject, html: m.html, text: m.text,
      })
      if (error) throw new Error(`Resend error: ${error.message}`)
    }
    console.log(`invoice-orders${run.dryRun ? ' (dry run)' : ''}: ${run.wouldCreate.length} would be created, ${run.ok.length} created, ${run.failed.length} failed, ${run.deferred.length} not reached, ${run.skipped.length} skipped`)
    return { statusCode: 200, body: 'ok' }
  } catch (err: any) {
    console.error('invoice-orders failed:', err.message, err.stack)
    try {
      const { Resend } = require('resend')
      await new Resend(process.env.RESEND_API_KEY).emails.send({
        from: process.env.KPI_FROM_EMAIL || process.env.SCHRIPPS_FROM_EMAIL || 'Newlight Breadworks <onboarding@resend.dev>',
        to: RECIPIENTS, subject: 'Invoice job FAILED to run', text: `The nightly invoice job failed: ${err.message}`,
      })
    } catch {}
    return { statusCode: 500, body: 'invoice-orders failed, see function log' }
  }
}
