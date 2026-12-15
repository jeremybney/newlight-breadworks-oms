// Scheduled function: finds "stuck" invoice records, emails what to do about each one, and (only when switched on) clears the safe ones.
// A stuck record is a freshbooksInvoiceCreateJournal entry with state "pending": an invoice attempt started but its
// result was never saved, so the invoice route refuses to create that order's invoice again (FRESHBOOKS_CREATE_REQUIRES_RECONCILIATION).
// For each stuck record on an order that is still open (no invoice number, not marked "Invoiced manually", delivery today or later)
// it looks in FreshBooks, using the client, to see whether an invoice already exists. It never creates, changes or deletes anything.
// Runs at 5:50 UTC (12:50 AM EST / 1:50 AM EDT). It emails only when something needs attention; a run started by hand ("Run now") always emails.
// CLEANUP (off by default): when poImportSettings/main.clearStuckRecords is true, it deletes the stuck record (only that one document) for
// orders where FreshBooks has nothing for the client around the delivery date AND the invoice is not due yet, so no invoice can exist.
// Each delete re-checks inside a transaction that the record is still "pending" and the order still has no invoice number and is not manual.
// With the setting off (or missing) it only lists what it would clear.
import { todayET, isInvoiceDue } from '../../src/lib/invoicing'
import { getValidAccessToken } from '../../src/lib/freshbooks-tokens'

const RECIPIENTS = ['ren@newlightbread.com', 'admin@newlightbread.com']
const TIME_BUDGET_MS = 20_000
const SCHEDULE_MINUTE = 50
const PARALLEL = 5

export interface FbInvoice { number: string; createDate: string; notes: string; deleted: boolean }

export type StuckKind = 'made-by-system' | 'possible-match' | 'nothing-found' | 'not-checked'
export interface StuckItem { orderId: string; who: string; deliveryDate: string; kind: StuckKind; invoiceNumber?: string; detail?: string }
export interface StuckReport {
  open: StuckItem[]
  clearable: StuckItem[]  // nothing found in FreshBooks and the invoice is not due yet
  harmless: number      // order already has an invoice number or is marked invoiced manually
  past: number          // delivery date already passed
  gone: number          // order missing or cancelled
  pendingTotal: number
}

/** Decide what a stuck record means for an open order, given the client's FreshBooks invoices (null = could not look). */
export function classifyOpen(orderId: string, deliveryDate: string, invoices: FbInvoice[] | null): { kind: StuckKind; invoiceNumber?: string; detail?: string } {
  if (invoices === null) return { kind: 'not-checked' }
  const live = invoices.filter(i => !i.deleted)
  const mine = live.find(i => (i.notes || '').includes(`NLB-${orderId}`))
  if (mine) return { kind: 'made-by-system', invoiceNumber: mine.number }
  const same = live.filter(i => i.createDate === deliveryDate)
  if (same.length) return { kind: 'possible-match', invoiceNumber: same.map(i => i.number).join(', ') }
  return { kind: 'nothing-found' }
}

/**
 * Builds the report. `db` is the Firestore Admin SDK; `listInvoices(clientId, deliveryDate)` returns that client's FreshBooks invoices
 * around the delivery date, or null when the lookup failed. Nothing is written.
 */
export async function buildStuckReport(
  db: any, today: string,
  listInvoices: (freshbooksClientId: string, deliveryDate: string) => Promise<FbInvoice[] | null>,
  opts: { budgetMs?: number; now?: () => number } = {},
): Promise<StuckReport> {
  const budgetMs = opts.budgetMs ?? TIME_BUDGET_MS
  const clock = opts.now ?? Date.now
  const started = clock()
  const report: StuckReport = { open: [], clearable: [], harmless: 0, past: 0, gone: 0, pendingTotal: 0 }

  const journals = await db.collection('freshbooksInvoiceCreateJournal').where('state', '==', 'pending').get()
  report.pendingTotal = journals.docs.length
  if (!journals.docs.length) return report

  const orderRefs = journals.docs.map((j: any) => db.collection('orders').doc(j.id))
  const orderSnaps: any[] = []
  for (let i = 0; i < orderRefs.length; i += 100) orderSnaps.push(...(await db.getAll(...orderRefs.slice(i, i + 100))))
  const custSnap = await db.collection('customers').get()
  const customers = new Map<string, any>(custSnap.docs.map((d: any) => [d.id, d.data()]))

  const openOrders: { id: string; o: any }[] = []
  for (const snap of orderSnaps) {
    const o = snap.exists ? snap.data() : null
    if (!o || o.status === 'cancelled') { report.gone++; continue }
    if (o.freshbooksInvoiceId || o.invoicedManually) { report.harmless++; continue }
    if (!o.deliveryDate || o.deliveryDate < today) { report.past++; continue }
    openOrders.push({ id: snap.id, o })
  }
  openOrders.sort((a, b) => a.o.deliveryDate.localeCompare(b.o.deliveryDate) || String(a.o.customerName).localeCompare(String(b.o.customerName)))

  // one FreshBooks lookup per client and delivery date, a few at a time, within the time budget
  const cache = new Map<string, Promise<FbInvoice[] | null>>()
  const lookup = (clientId: string, date: string) => {
    const key = `${clientId}|${date}`
    if (!cache.has(key)) cache.set(key, listInvoices(clientId, date).catch(() => null))
    return cache.get(key)!
  }
  for (let i = 0; i < openOrders.length; i += PARALLEL) {
    const batch = openOrders.slice(i, i + PARALLEL)
    await Promise.all(batch.map(async ({ id, o }) => {
      const who = `${o.customerName} (${o.deliveryDate})`
      const clientId = customers.get(o.customerId)?.freshbooksId
      let verdict: { kind: StuckKind; invoiceNumber?: string; detail?: string }
      if (!clientId) verdict = { kind: 'not-checked', detail: 'no FreshBooks ID on the customer' }
      else if (clock() - started > budgetMs) verdict = { kind: 'not-checked', detail: 'ran out of time, run again' }
      else verdict = classifyOpen(id, o.deliveryDate, await lookup(String(clientId), o.deliveryDate))
      report.open.push({ orderId: id, who, deliveryDate: o.deliveryDate, ...verdict })
    }))
  }
  report.open.sort((a, b) => a.deliveryDate.localeCompare(b.deliveryDate) || a.who.localeCompare(b.who))
  report.clearable = report.open.filter(x => x.kind === 'nothing-found' && !isInvoiceDue(x.deliveryDate, today))
  return report
}

/** Deletes the stuck record for each item, one document at a time, only if it is still pending and the order is still open. Returns how many were cleared. */
export async function clearStuckRecords(db: any, items: StuckItem[]): Promise<number> {
  let cleared = 0
  for (const it of items) {
    const jRef = db.collection('freshbooksInvoiceCreateJournal').doc(it.orderId)
    const oRef = db.collection('orders').doc(it.orderId)
    const did = await db.runTransaction(async (tx: any) => {
      const j = (await tx.get(jRef)).data()
      const o = (await tx.get(oRef)).data()
      if (!j || j.state !== 'pending') return false
      if (!o || o.status === 'cancelled' || o.freshbooksInvoiceId || o.invoicedManually) return false
      tx.delete(jRef)
      return true
    })
    if (did) cleared++
  }
  return cleared
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function buildStuckEmail(r: StuckReport, today: string, manual: boolean, cleanup: { on: boolean; cleared: number } = { on: false, cleared: 0 }) {
  const group = (kind: StuckKind) => r.open.filter(x => x.kind === kind)
  const li = (xs: StuckItem[], withNumber: boolean) =>
    `<ul>${xs.map(x => `<li>${esc(x.who)}${withNumber && x.invoiceNumber ? ` - FreshBooks #${esc(x.invoiceNumber)}` : ''}${x.detail ? ` (${esc(x.detail)})` : ''}<br><small>order ID ${esc(x.orderId)}</small></li>`).join('')}</ul>`
  const sys = group('made-by-system'), poss = group('possible-match'), none = group('nothing-found'), unchecked = group('not-checked')
  const parts = [
    `<p>Stuck invoice records, ${today}${manual ? ' (test run)' : ''}: <b>${r.open.length}</b> open orders need attention. Nothing was changed.</p>`,
    r.clearable.length ? (cleanup.on
      ? `<p><b>Cleanup is ON: ${cleanup.cleared} of ${r.clearable.length} stuck records were cleared</b> (nothing in FreshBooks and not due yet). Those orders will invoice normally when they come due.</p>`
      : `<p><b>Cleanup is OFF.</b> ${r.clearable.length} of these (nothing in FreshBooks and not due yet) would be cleared if poImportSettings/main.clearStuckRecords is set to true.</p>`) : '',
    `<p>These orders have a leftover "pending" invoice record, so the system refuses to invoice them (FRESHBOOKS_CREATE_REQUIRES_RECONCILIATION) until a person decides. They will fail every night until then.</p>`,
    sys.length ? `<p><b>1. The system DID create an invoice in FreshBooks, but the OMS never saved it:</b></p>${li(sys, true)}<p>Do not create another. On Edit Orders click "Invoiced manually" for each, or ask Claude to record the number.</p>` : '',
    poss.length ? `<p><b>2. FreshBooks has an invoice for this client dated the delivery day (probably made by hand):</b></p>${li(poss, true)}<p>Open it in FreshBooks to confirm it is the right order, then click "Invoiced manually" on Edit Orders.</p>` : '',
    none.length ? `<p><b>3. No invoice found in FreshBooks for these:</b></p>${li(none, false)}<p>Check FreshBooks yourself (the invoice might be under another date). If there is none, tell Claude and the stuck record will be cleared safely so the invoice can be created.</p>` : '',
    unchecked.length ? `<p><b>4. Could not be checked this run:</b></p>${li(unchecked, false)}<p>Run this report again ("Run now" in Netlify), or check these in FreshBooks by hand.</p>` : '',
    `<p><small>Also found: ${r.harmless} stuck records on orders that already have an invoice number or are marked manual (harmless), ${r.past} on past deliveries, ${r.gone} on missing or cancelled orders. ${r.pendingTotal} pending records in total.</small></p>`,
  ].filter(Boolean).join('\n')
  const subject = r.open.length ? `Stuck invoices: ${r.open.length} open orders need attention` : `Stuck invoices: none open (${r.pendingTotal} old records, harmless)`
  return { subject, html: parts, text: parts.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') }
}

function getAdmin() {
  const admin = require('firebase-admin')
  if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY!)) })
  return admin
}

function fbAccountId() {
  const raw = process.env.FRESHBOOKS_ACCOUNT_ID || ''
  return raw.includes('-') ? raw.split('-')[0] : raw
}

const addDaysIso = (iso: string, n: number) => {
  const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10)
}

/** Read-only FreshBooks lookup: the client's invoices created within 3 days of the delivery date. */
async function listClientInvoices(accessToken: string, clientId: string, deliveryDate: string): Promise<FbInvoice[] | null> {
  const qs = new URLSearchParams({
    'search[customerid]': clientId,
    'search[date_min]': addDaysIso(deliveryDate, -3),
    'search[date_max]': addDaysIso(deliveryDate, 3),
    per_page: '100',
  })
  const res = await fetch(`https://api.freshbooks.com/accounting/account/${fbAccountId()}/invoices/invoices?${qs.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}`, 'Api-Version': 'alpha' },
  })
  if (!res.ok) return null
  const data: any = await res.json().catch(() => null)
  const list = data?.response?.result?.invoices
  if (!Array.isArray(list)) return null
  return list.map((i: any) => ({
    number: String(i.invoice_number ?? ''),
    createDate: String(i.create_date ?? '').slice(0, 10),
    notes: String(i.notes ?? ''),
    deleted: Number(i.vis_state) === 2,
  }))
}

export const handler = async () => {
  const minute = new Date().getUTCMinutes()
  const manual = Math.abs(minute - SCHEDULE_MINUTE) > 3
  try {
    const admin = getAdmin()
    const accessToken = await getValidAccessToken()
    const today = todayET()
    const db = admin.firestore()
    const report = await buildStuckReport(db, today, (clientId, date) => listClientInvoices(accessToken, clientId, date))
    const settings = await db.collection('poImportSettings').doc('main').get()
    const cleanupOn = settings.exists && settings.data()?.clearStuckRecords === true
    const cleared = cleanupOn ? await clearStuckRecords(db, report.clearable) : 0
    if (cleanupOn) console.log(`stuck-invoices: cleared ${cleared} of ${report.clearable.length}`)
    console.log(`stuck-invoices: ${report.pendingTotal} pending, ${report.open.length} open, ${report.harmless} harmless, ${report.past} past, ${report.gone} gone`)
    if (manual || report.open.length) {
      const m = buildStuckEmail(report, today, manual, { on: cleanupOn, cleared })
      const { Resend } = require('resend')
      const { error } = await new Resend(process.env.RESEND_API_KEY).emails.send({
        from: process.env.KPI_FROM_EMAIL || process.env.SCHRIPPS_FROM_EMAIL || 'Newlight Breadworks <onboarding@resend.dev>',
        to: RECIPIENTS, subject: m.subject, html: m.html, text: m.text,
      })
      if (error) throw new Error(`Resend error: ${error.message}`)
    }
    return { statusCode: 200, body: 'ok' }
  } catch (err: any) {
    console.error('stuck-invoices failed:', err.message, err.stack)
    return { statusCode: 500, body: 'stuck-invoices failed, see function log' }
  }
}
