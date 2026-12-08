'use client'
// The Approve step for an order that came from the email inbox. This is the ONLY place on the
// PO Importer page that writes anything. It can do nothing unless the setting
// poImportSettings/main.approvalEnabled is true (it is off until the owner turns it on in Firebase).
// Safety order: re-check the order is ready, look for duplicates, show a summary, ask for
// confirmation, claim the email so two people cannot approve it at once, create the order, then
// mark the email "Order created". If invoice creation is also switched on (poImportSettings/main.invoicesEnabled),
// the FreshBooks invoice is then created through the same route the New Order page uses, and the result is
// shown and recorded; a failed invoice never undoes the order and can be retried.
import { useEffect, useState } from 'react'
import { collection, doc, getDoc, getDocs, query, runTransaction, updateDoc, where } from 'firebase/firestore'
import { auth, db } from '@/lib/firebase'
import { ordersService } from '@/lib/db'
import { Customer, Product } from '@/types'
import { PreviewOrder } from '@/lib/poimport/types'
import { blockingCount } from '@/lib/poimport/build'
import { invoiceDueDate, isInvoiceDue, todayET } from '@/lib/invoicing'
import { buildOrderDraft, buildInvoicePayload, findOrderDuplicates, confirmationText, signatureName, gmailFindUrl, messageIdFromRaw, ExistingOrder, InvoicePayload, OrderDraft, DraftSummary, DuplicateResult } from '@/lib/poimport/approve'
import { CheckCircle, Lock } from 'lucide-react'

type Phase = 'idle' | 'checking' | 'confirm' | 'creating' | 'done' | 'error'
const money = (n: number) => `$${n.toFixed(2)}`

// Reply-all helper shown after an order is created. It sends nothing: the admin copies the text and
// presses Reply all in Gmail themselves.
function ReplyBox({ poNumber, deliveryDate, inboxId, userEmail }: { poNumber: string | null; deliveryDate: string; inboxId: string; userEmail: string }) {
  const [text, setText] = useState(confirmationText(poNumber, deliveryDate, signatureName(userEmail)))
  const [copied, setCopied] = useState('')
  const [mailUrl, setMailUrl] = useState(gmailFindUrl(null, inboxId))
  // Look up the original email's Message-ID so the link can find that exact email in Gmail.
  useEffect(() => {
    let live = true
    getDoc(doc(db, 'poEmails', inboxId)).then(snap => {
      if (live && snap.exists()) setMailUrl(gmailFindUrl(messageIdFromRaw((snap.data() as any).raw), inboxId))
    }).catch(() => {})
    return () => { live = false }
  }, [inboxId])
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied('Copied. Paste it into your reply.') }
    catch { setCopied('Could not copy automatically. Select the text and copy it.') }
  }
  return (
    <div className="mt-3 p-3 rounded border border-green-300 bg-white text-bark-900">
      <div className="font-semibold">Confirm to the customer (optional)</div>
      <div className="text-xs text-bark-800/70 mt-0.5">The OMS does not send anything. Copy this text, press <b>Find email in Gmail</b>, open the email that shows up, press <b>Reply all</b>, paste, and send.</div>
      <textarea className="input mt-2 w-full text-sm font-sans" rows={6} value={text} onChange={e => { setText(e.target.value); setCopied('') }} />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button className="btn-secondary text-xs py-1" onClick={copy}>Copy text</button>
        <a className="btn-ghost text-xs py-1" href={mailUrl} target="_blank" rel="noopener noreferrer">Find email in Gmail</a>
        {copied && <span className="text-xs text-green-800">{copied}</span>}
      </div>
    </div>
  )
}

export default function ApproveBox({ pv, customers, products, inboxId, enabled, invoices, userId, userEmail, onCreated }: {
  pv: PreviewOrder; customers: Customer[]; products: Product[]; inboxId: string
  enabled: boolean | null; invoices: boolean; userId: string; userEmail: string; onCreated: () => void
}) {
  const [phase, setPhase] = useState<Phase>('idle')
  const [errors, setErrors] = useState<string[]>([])
  const [draft, setDraft] = useState<OrderDraft | null>(null)
  const [summary, setSummary] = useState<DraftSummary | null>(null)
  const [dup, setDup] = useState<DuplicateResult | null>(null)
  const [ack, setAck] = useState(false)
  const [orderId, setOrderId] = useState('')
  const [payload, setPayload] = useState<InvoicePayload | null>(null)
  const [invBusy, setInvBusy] = useState(false)
  const [invNumber, setInvNumber] = useState('')
  const [invError, setInvError] = useState('')
  const [invLater, setInvLater] = useState('')   // date the invoice will be created automatically

  const nBlock = blockingCount(pv)

  const sendInvoice = async (oid: string, body: InvoicePayload) => {
    setInvBusy(true); setInvError('')
    const ref = doc(db, 'poEmails', inboxId)
    try {
      // Never create a second invoice: if the order already carries one, show it instead.
      const o = await getDoc(doc(db, 'orders', oid))
      const existing = o.exists() ? (o.data() as any) : null
      if (existing?.freshbooksInvoiceId) {
        setInvNumber(existing.freshbooksInvoiceNumber || String(existing.freshbooksInvoiceId))
        await updateDoc(ref, { invoiceId: String(existing.freshbooksInvoiceId), invoiceNumber: existing.freshbooksInvoiceNumber || null, invoiceError: null })
        return
      }
      const idToken = await auth.currentUser?.getIdToken()
      const res = await fetch('/api/freshbooks/invoice', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) }, body: JSON.stringify(body) })
      const d: any = await res.json().catch(() => ({}))
      if (res.ok && d.invoiceNumber) {
        setInvNumber(d.invoiceNumber)
        await updateDoc(ref, { invoiceId: String(d.invoiceId || ''), invoiceNumber: d.invoiceNumber, invoiceError: null })
      } else {
        throw new Error(d.error || `FreshBooks returned status ${res.status}`)
      }
    } catch (e: any) {
      const msg = e?.message || String(e)
      setInvError(msg)
      try { await updateDoc(ref, { invoiceError: msg }) } catch {}
    } finally {
      setInvBusy(false)
    }
  }

  if (phase === 'done') {
    return (
      <div className="mt-5 p-4 rounded border border-green-400 bg-green-50 text-sm text-green-900">
        <div className="font-semibold flex items-center gap-1"><CheckCircle className="w-4 h-4" /> Order created</div>
        <div className="mt-1">Order {orderId} was created for {draft?.customerName} for delivery {draft?.deliveryDate}. Find it on the Orders pages like any other order.</div>
        {!payload && invLater && <div className="mt-1">The FreshBooks invoice will be created automatically on <b>{invLater}</b> at 12:00 AM (the day before delivery).</div>}
        {!payload && !invLater && <div className="mt-1">No invoice was created (invoice creation is switched off).</div>}
        {payload && invBusy && <div className="mt-1">Creating the FreshBooks invoice…</div>}
        {payload && !invBusy && invNumber && <div className="mt-1">FreshBooks invoice <b>{invNumber}</b> was created.</div>}
        {payload && !invBusy && !invNumber && invError && (
          <div className="mt-2 p-3 rounded border border-red-300 bg-red-50 text-red-800">
            <div className="font-semibold">The order exists, but the FreshBooks invoice was not created.</div>
            <div className="mt-1">{invError}</div>
            <div className="mt-1 text-xs">If this was a timeout or a network error, check FreshBooks first. Retry never makes a second invoice if the order already has one recorded.</div>
            <button className="btn-secondary mt-2" onClick={() => sendInvoice(orderId, payload)}>Retry invoice</button>
          </div>
        )}
        {draft && <ReplyBox poNumber={draft.poNumber} deliveryDate={draft.deliveryDate} inboxId={inboxId} userEmail={userEmail} />}
      </div>
    )
  }

  if (enabled !== true) {
    return (
      <div className="mt-5 p-3 rounded border border-wheat-300 bg-wheat-100 text-sm text-bark-800/80 flex gap-2 items-start">
        <Lock className="w-4 h-4 mt-0.5 shrink-0" />
        <div><b>Order creation is switched off.</b> This is a preview only. Nothing here can create an order yet.</div>
      </div>
    )
  }

  const check = async () => {
    setErrors([])
    const customer = customers.find(c => c.id === pv.customer?.id)
    const built = buildOrderDraft(pv, customer, products, { createdBy: userId, sourceEmailId: inboxId })
    if (!built.ok) { setErrors(built.errors); setPhase('error'); return }
    if (invoices && !customer?.freshbooksId) {
      setErrors([`No FreshBooks ID is set for ${customer?.name}. Add it on the customer page first, so the order and its invoice can be created together.`]); setPhase('error'); return
    }
    setPhase('checking')
    try {
      const rec = await getDoc(doc(db, 'poEmails', inboxId))
      const st = rec.exists() ? (rec.data() as any).status : null
      if (!rec.exists()) throw new Error('This email is no longer in the inbox list.')
      if (st === 'order_created') throw new Error(`An order was already created from this email (${(rec.data() as any).orderId || 'id unknown'}).`)
      if (st === 'ignored') throw new Error('This email was marked ignored, so it cannot be approved.')

      const byDate = await ordersService.getByDate(built.draft.deliveryDate)
      const poSnap = built.draft.poNumber
        ? await getDocs(query(collection(db, 'orders'), where('poNumber', '==', built.draft.poNumber)))
        : null
      const all = new Map<string, ExistingOrder>()
      byDate.forEach(o => all.set(o.id, o as any))
      poSnap?.docs.forEach(d => all.set(d.id, { id: d.id, ...(d.data() as any) }))
      const found = findOrderDuplicates(Array.from(all.values()), {
        customerId: built.draft.customerId, deliveryDate: built.draft.deliveryDate, poNumber: built.draft.poNumber,
      })
      if (found.samePo) {
        throw new Error(`PO ${built.draft.poNumber} already became an order for ${found.samePo.customerName || 'this customer'} (delivery ${found.samePo.deliveryDate}). Nothing was created.`)
      }
      setDraft(built.draft); setSummary(built.summary); setDup(found); setAck(false); setPhase('confirm')
    } catch (e: any) {
      setErrors([e?.message || String(e)]); setPhase('error')
    }
  }

  const create = async () => {
    if (!draft) return
    setPhase('creating')
    const ref = doc(db, 'poEmails', inboxId)
    let claimedFrom: string | null = null
    let createdId = ''
    try {
      await runTransaction(db, async tx => {
        const s = await tx.get(ref)
        if (!s.exists()) throw new Error('This email is no longer in the inbox list.')
        const d: any = s.data()
        if (d.status === 'order_created') throw new Error('An order was already created from this email.')
        if (d.status === 'creating' && Date.now() - Date.parse(d.claimedAt || '') < 5 * 60_000) {
          throw new Error(`${d.claimedBy || 'Someone'} is creating this order right now. Wait a minute and refresh.`)
        }
        claimedFrom = d.status
        tx.update(ref, { status: 'creating', claimedBy: userEmail, claimedAt: new Date().toISOString() })
      })
      createdId = await ordersService.create(draft as any)
      await updateDoc(ref, { status: 'order_created', orderId: createdId, handledBy: userEmail, handledAt: new Date().toISOString() })
      setOrderId(createdId)
      const customer = customers.find(c => c.id === draft.customerId)
      const body = invoices && customer && summary ? buildInvoicePayload(createdId, draft, customer, summary) : null
      const dueNow = !!body && isInvoiceDue(draft.deliveryDate, todayET())
      if (body && !dueNow) setInvLater(invoiceDueDate(draft.deliveryDate))
      setPayload(dueNow ? body : null); setPhase('done'); onCreated()
      if (body && dueNow) await sendInvoice(createdId, body)
    } catch (e: any) {
      if (createdId) {
        setErrors([`The order WAS created (id ${createdId}), but the inbox record could not be updated: ${e?.message || e}. Do not approve this email again; tell Ren.`])
      } else {
        if (claimedFrom) { try { await updateDoc(ref, { status: claimedFrom, claimedBy: null, claimedAt: null }) } catch {} }
        setErrors([e?.message || String(e)])
      }
      setPhase('error')
    }
  }

  return (
    <div className="mt-5 p-4 rounded border border-bark-800/20 bg-white">
      <div className="font-semibold text-bark-900 text-sm mb-2">Approve this order</div>

      {phase === 'error' && (
        <div className="mb-3 p-3 rounded border border-red-300 bg-red-50 text-sm text-red-800">
          <ul className="list-disc ml-5 space-y-0.5">{errors.map((m, i) => <li key={i}>{m}</li>)}</ul>
        </div>
      )}

      {(phase === 'idle' || phase === 'error' || phase === 'checking') && (
        <div className="flex items-center gap-3 flex-wrap">
          <button className="btn-primary" disabled={nBlock > 0 || phase === 'checking'} onClick={check}>
            {phase === 'checking' ? 'Checking…' : 'Approve and create order'}
          </button>
          <span className="text-xs text-bark-800/60">
            {nBlock > 0 ? `Resolve the ${nBlock} blocking issue(s) above first.` : 'You will see a summary and be asked to confirm before anything is created.'}
          </span>
        </div>
      )}

      {(phase === 'confirm' || phase === 'creating') && draft && summary && dup && (
        <div className="text-sm text-bark-900 space-y-3">
          <div className="p-3 rounded bg-cream-100 border border-wheat-300">
            <div><b>{draft.customerName}</b>, delivery <b>{draft.deliveryDate}</b>{draft.poNumber ? <>, PO <b>{draft.poNumber}</b></> : null}</div>
            <div className="mt-1">{summary.itemCount} product line(s) · subtotal {money(summary.subtotal)}
              {summary.fuel > 0 && <> · fuel surcharge {money(summary.fuel)}</>}
              {summary.cc > 0 && <> · card surcharge {money(summary.cc)}</>}
              {' '}· <b>total {money(summary.total)}</b></div>
            <div className="mt-1 text-xs text-bark-800/60">Created as a confirmed order, the same as one typed on the New Order page.{' '}
              {invoices ? <b>The FreshBooks invoice is created automatically at 12:00 AM the day before delivery (right away if that time has already passed).</b> : 'No FreshBooks invoice is created (invoice creation is switched off).'}</div>
          </div>

          {dup.sameDay.length > 0 && (
            <div className="p-3 rounded border border-amber-300 bg-amber-50 text-amber-900">
              <div className="font-semibold">{draft.customerName} already has {dup.sameDay.length} order(s) for {draft.deliveryDate}:</div>
              <ul className="list-disc ml-5">{dup.sameDay.map(o => <li key={o.id}>Order {o.id}{o.poNumber ? ` (PO ${o.poNumber})` : ' (no PO number, probably typed in by hand)'}{typeof o.totalAmount === 'number' ? `, ${money(o.totalAmount)}` : ''}</li>)}</ul>
              <label className="flex items-center gap-2 mt-2">
                <input type="checkbox" checked={ack} onChange={e => setAck(e.target.checked)} />
                I checked: this is a separate order, not one that was already entered.
              </label>
            </div>
          )}

          <div className="flex items-center gap-3">
            <button className="btn-primary" disabled={phase === 'creating' || (dup.sameDay.length > 0 && !ack)} onClick={create}>
              {phase === 'creating' ? 'Creating…' : 'Yes, create the order'}
            </button>
            <button className="btn-ghost" disabled={phase === 'creating'} onClick={() => setPhase('idle')}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  )
}
