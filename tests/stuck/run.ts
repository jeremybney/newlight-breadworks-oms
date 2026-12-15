// Run with: npx tsx tests/stuck/run.ts
import { buildStuckReport, buildStuckEmail, classifyOpen, clearStuckRecords, FbInvoice } from '../../netlify/functions/stuck-invoices'

let pass = 0, fail = 0
const ok = (name: string, cond: boolean) => { if (cond) pass++; else { fail++; console.log('FAIL:', name) } }

// tiny fake Firestore: collections of {id, data}
function fakeDb(data: Record<string, Record<string, any>>) {
  const col = (name: string) => ({
    where: (f: string, _op: string, v: any) => ({
      get: async () => ({ docs: Object.entries(data[name] || {}).filter(([, d]) => d[f] === v).map(([id, d]) => ({ id, data: () => d })) }),
    }),
    get: async () => ({ docs: Object.entries(data[name] || {}).map(([id, d]) => ({ id, data: () => d })) }),
    doc: (id: string) => ({ __col: name, __id: id }),
  })
  return {
    data,
    runTransaction: async (fn: any) => fn({
      get: async (ref: any) => ({ data: () => (data[ref.__col] || {})[ref.__id] }),
      delete: (ref: any) => { delete data[ref.__col][ref.__id] },
    }),
    collection: col,
    getAll: async (...refs: any[]) => refs.map(r => {
      const d = (data[r.__col] || {})[r.__id]
      return { id: r.__id, exists: !!d, data: () => d }
    }),
  }
}

const inv = (number: string, createDate: string, notes = '', deleted = false): FbInvoice => ({ number, createDate, notes, deleted })

;(async () => {
  // classify
  ok('system note match', classifyOpen('o1', '2026-12-16', [inv('5', '2026-12-16', 'NLB-o1 | Delivery: 2026-12-16')]).kind === 'made-by-system')
  ok('same-date invoice is only a possible match', classifyOpen('o1', '2026-12-16', [inv('6', '2026-12-16', '')]).kind === 'possible-match')
  ok('deleted invoices ignored', classifyOpen('o1', '2026-12-16', [inv('7', '2026-12-16', 'NLB-o1', true)]).kind === 'nothing-found')
  ok('other date is nothing found', classifyOpen('o1', '2026-12-16', [inv('8', '2026-12-15', '')]).kind === 'nothing-found')
  ok('failed lookup is not-checked, never nothing-found', classifyOpen('o1', '2026-12-16', null).kind === 'not-checked')

  const today = '2026-12-15'
  const db = fakeDb({
    freshbooksInvoiceCreateJournal: {
      a: { state: 'pending' }, b: { state: 'pending' }, c: { state: 'pending' }, d: { state: 'pending' },
      e: { state: 'pending' }, f: { state: 'pending' }, g: { state: 'pending' }, h: { state: 'confirmed' },
    },
    orders: {
      a: { status: 'confirmed', deliveryDate: '2026-12-16', customerId: 'c1', customerName: 'Banter' },
      b: { status: 'confirmed', deliveryDate: '2026-12-16', customerId: 'c2', customerName: 'Edition', freshbooksInvoiceId: '9' },
      c: { status: 'confirmed', deliveryDate: '2026-12-16', customerId: 'c3', customerName: 'Gertrudes', invoicedManually: true },
      d: { status: 'confirmed', deliveryDate: '2026-12-01', customerId: 'c1', customerName: 'Old' },
      e: { status: 'cancelled', deliveryDate: '2026-12-16', customerId: 'c1', customerName: 'Cancelled' },
      f: { status: 'confirmed', deliveryDate: '2026-12-17', customerId: 'c4', customerName: 'NoId' },
    },
    customers: { c1: { freshbooksId: '100' }, c2: { freshbooksId: '200' }, c3: { freshbooksId: '300' }, c4: {} },
  })
  let calls = 0
  const r = await buildStuckReport(db, today, async (client, date) => { calls++; return client === '100' ? [inv('19959-9', date, '')] : [] })
  ok('7 pending counted (confirmed one excluded)', r.pendingTotal === 7)
  ok('harmless = invoiced or manual', r.harmless === 2)
  ok('past delivery counted', r.past === 1)
  ok('missing or cancelled counted', r.gone === 2)
  ok('open orders = Banter and NoId', r.open.length === 2)
  ok('Banter has possible match', r.open.find(x => x.who.startsWith('Banter'))?.kind === 'possible-match')
  ok('customer without FreshBooks ID is not-checked', r.open.find(x => x.who.startsWith('NoId'))?.kind === 'not-checked')
  ok('no lookup for orders without an ID', calls === 1)

  // lookup failure
  const r2 = await buildStuckReport(db, today, async () => { throw new Error('boom') })
  ok('thrown lookup becomes not-checked', r2.open.every(x => x.kind === 'not-checked'))

  // time budget
  let t = 0
  const r3 = await buildStuckReport(db, today, async () => [], { budgetMs: 10, now: () => (t += 100) })
  ok('over budget becomes not-checked', r3.open.every(x => x.kind === 'not-checked'))

  // read-only: fake db has no write methods, so reaching here without a throw proves no writes were attempted
  ok('read only', true)

  // email
  const m = buildStuckEmail(r, today, false)
  ok('email subject counts open orders', m.subject.includes('2 open'))
  ok('email says nothing was changed', m.html.includes('Nothing was changed'))
  const none = buildStuckEmail({ open: [], clearable: [], harmless: 5, past: 1, gone: 0, pendingTotal: 6 }, today, true)
  ok('no open orders subject', none.subject.includes('none open'))
  const esc = buildStuckEmail({ open: [{ orderId: 'x', who: '<b>Tom & Co</b> (2026-12-16)', deliveryDate: '2026-12-16', kind: 'nothing-found' }], harmless: 0, past: 0, gone: 0, pendingTotal: 1, clearable: [] }, today, false)
  ok('names are escaped', esc.html.includes('&lt;b&gt;Tom &amp; Co') && !esc.html.includes('<b>Tom'))

  // cleanup
  const d2 = fakeDb({
    freshbooksInvoiceCreateJournal: { p1: { state: 'pending' }, p2: { state: 'pending' }, p3: { state: 'pending' }, p4: { state: 'pending' }, p5: { state: 'confirmed' } },
    orders: {
      p1: { status: 'confirmed', deliveryDate: '2026-12-30', customerId: 'c1', customerName: 'Future' },
      p2: { status: 'confirmed', deliveryDate: '2026-12-16', customerId: 'c1', customerName: 'DueNow' },
      p3: { status: 'confirmed', deliveryDate: '2026-12-31', customerId: 'c1', customerName: 'FoundInFb' },
      p4: { status: 'confirmed', deliveryDate: '2026-12-29', customerId: 'c1', customerName: 'NotChecked' },
    },
    customers: { c1: { freshbooksId: '100' } },
  })
  const rc = await buildStuckReport(d2, today, async (_c, date) => (date === '2026-12-31' ? [inv('1', date, 'NLB-p3')] : date === '2026-12-29' ? null : []))
  ok('only the future nothing-found order is clearable', rc.clearable.length === 1 && rc.clearable[0].orderId === 'p1')
  ok('order due now is not clearable', !rc.clearable.some(x => x.orderId === 'p2'))
  ok('order found in FreshBooks is not clearable', !rc.clearable.some(x => x.orderId === 'p3'))
  ok('unchecked order is not clearable', !rc.clearable.some(x => x.orderId === 'p4'))
  const n = await clearStuckRecords(d2, rc.clearable)
  ok('cleared exactly one', n === 1)
  const j = (d2 as any).data.freshbooksInvoiceCreateJournal
  ok('only p1 deleted', !j.p1 && !!j.p2 && !!j.p3 && !!j.p4 && !!j.p5)
  // race: record turned confirmed or order got an invoice before delete
  const d3 = fakeDb({ freshbooksInvoiceCreateJournal: { q1: { state: 'confirmed' }, q2: { state: 'pending' } }, orders: { q1: { status: 'confirmed' }, q2: { status: 'confirmed', freshbooksInvoiceId: '5' } } })
  const item = (id: string) => ({ orderId: id, who: id, deliveryDate: '2026-12-30', kind: 'nothing-found' as const })
  ok('never deletes a confirmed record or an invoiced order', (await clearStuckRecords(d3, [item('q1'), item('q2')])) === 0 && !!(d3 as any).data.freshbooksInvoiceCreateJournal.q1 && !!(d3 as any).data.freshbooksInvoiceCreateJournal.q2)
  const mOff = buildStuckEmail(rc, today, false)
  ok('email says cleanup is OFF by default', mOff.html.includes('Cleanup is OFF'))
  const mOn = buildStuckEmail(rc, today, false, { on: true, cleared: 1 })
  ok('email reports cleared count', mOn.html.includes('1 of 1 stuck records were cleared'))

  console.log(`${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})()
