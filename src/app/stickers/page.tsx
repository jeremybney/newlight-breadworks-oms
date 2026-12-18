'use client'
import { useState, useEffect, useMemo } from 'react'
import AppShell from '@/components/layout/AppShell'
import { ordersService, customersService } from '@/lib/db'
import { Order, Customer, OrderItem } from '@/types'
import { format, addDays } from 'date-fns'
import { Printer, ChevronDown, ChevronRight, Minus, Plus } from 'lucide-react'
import { DEFAULT_UNITS_PER_BOX, FALLBACK_UNITS_PER_BOX, labelPlan, predictBoxes, productKey } from '@/lib/boxPrediction'
import { boxSizesDb } from '@/lib/boxSizesDb'

const MAX_ITEMS_PER_LABEL = 7

export default function StickersPage() {
  const [date, setDate] = useState(format(addDays(new Date(), 1), 'yyyy-MM-dd'))
  const [orders, setOrders] = useState<Order[]>([])
  const [customers, setCustomers] = useState<Map<string, Customer>>(new Map())
  const [selectedOrderIds, setSelectedOrderIds] = useState<Set<string>>(new Set())
  const [printMode, setPrintMode] = useState<'stickers' | 'checklist' | null>(null)
  // Boxes: predicted for each order; the +/- on the left changes the count for this page only (nothing is saved)
  const [table, setTable] = useState<Record<string, number>>({ ...DEFAULT_UNITS_PER_BOX })
  const [boxOverride, setBoxOverride] = useState<Map<string, number>>(new Map())
  const [panelOpen, setPanelOpen] = useState(false)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [saveMsg, setSaveMsg] = useState('')

  useEffect(() => {
    if (printMode) {
      const t = setTimeout(() => {
        window.print()
        setPrintMode(null)
      }, 50)
      return () => clearTimeout(t)
    }
  }, [printMode])

  useEffect(() => {
    const unsub = ordersService.subscribeByDate(date, (fetchedOrders) => {
      const active = fetchedOrders.filter(o => o.status !== 'cancelled')
      setOrders(active)
      setSelectedOrderIds(new Set(active.map(o => o.id)))
    })
    return unsub
  }, [date])

  useEffect(() => { boxSizesDb.get().then(setTable) }, [])

  useEffect(() => {
    customersService.getAll().then(list => {
      setCustomers(new Map(list.map(c => [c.id, c])))
    })
  }, [])

  const selectedOrders = orders.filter(o => selectedOrderIds.has(o.id))

  const predicted = useMemo(() => {
    const m = new Map<string, number>()
    for (const o of orders) m.set(o.id, predictBoxes(o.customerName, o.items, table).boxes)
    return m
  }, [orders, table])
  const boxesFor = (o: Order) => boxOverride.get(o.id) ?? predicted.get(o.id) ?? 1
  const changeBoxes = (o: Order, delta: number) => {
    setBoxOverride(prev => {
      const next = new Map(prev)
      next.set(o.id, Math.max(1, Math.min(60, (prev.get(o.id) ?? predicted.get(o.id) ?? 1) + delta)))
      return next
    })
  }
  const plansFor = (o: Order) => labelPlan(o.items, boxesFor(o), MAX_ITEMS_PER_LABEL)
  const totalLabels = selectedOrders.reduce((s, o) => s + plansFor(o).length, 0)

  // Box sizes panel: every product in the table plus any product on this date's orders that has no number yet
  const panelKeys = useMemo(() => {
    const keys = new Set<string>(Object.keys(table))
    for (const o of orders) for (const i of o.items) keys.add(productKey(i.productName))
    return Array.from(keys).sort((a, b) => a.localeCompare(b))
  }, [table, orders])
  const draftValue = (k: string) => (k in draft ? draft[k] : table[k] ? String(table[k]) : '')
  const saveTable = async () => {
    const next: Record<string, number> = {}
    for (const k of panelKeys) {
      const v = parseFloat(draftValue(k))
      if (v > 0) next[k] = v
    }
    try {
      await boxSizesDb.save(next)
      setTable({ ...next })
      setDraft({})
      setSaveMsg('Saved')
    } catch {
      setSaveMsg('Could not save. Ask Claude about the Firestore rule for labelConfig.')
    }
  }
  const resetTable = () => { setDraft({}); setTable({ ...DEFAULT_UNITS_PER_BOX }); setSaveMsg('Showing the starting numbers. Click Save to keep them.') }

  const toggleOrder = (id: string) => {
    setSelectedOrderIds(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  return (
    <AppShell>
      {/* ── Controls (hidden on print) ── */}
      <div className="no-print max-w-6xl mx-auto">
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="section-header">Sticker Generator</h1>
            <p className="text-bark-800/60 text-sm">Generate 3×2" shipping labels for orders</p>
          </div>
          <div className="flex items-center gap-3">
            <input type="date" value={date} onChange={e => setDate(e.target.value)} className="input w-44" />
            <button onClick={() => setPrintMode('checklist')} className="btn-secondary flex items-center gap-2">
              <Printer className="w-4 h-4" />
              Print Checklist
            </button>
            <button onClick={() => setPrintMode('stickers')} className="btn-primary flex items-center gap-2">
              <Printer className="w-4 h-4" />
              Print {totalLabels} Label{totalLabels !== 1 ? 's' : ''}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-6">
          {/* Order Selection */}
          <div className="col-span-1 card p-4">
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-display text-base">Select Orders</h3>
              <div className="flex gap-2">
                <button onClick={() => setSelectedOrderIds(new Set(orders.map(o => o.id)))}
                  className="text-xs text-wheat-600 hover:text-wheat-700">All</button>
                <span className="text-bark-800/30">|</span>
                <button onClick={() => setSelectedOrderIds(new Set())}
                  className="text-xs text-wheat-600 hover:text-wheat-700">None</button>
              </div>
            </div>
            <div className="space-y-1.5 max-h-[60vh] overflow-y-auto">
              {orders.map(order => {
                const customer = customers.get(order.customerId)
                const checked = selectedOrderIds.has(order.id)
                return (
                  <label key={order.id}
                    className={`flex items-start gap-2.5 p-2.5 rounded cursor-pointer transition-colors ${checked ? 'bg-wheat-400/15' : 'hover:bg-cream-100'}`}>
                    <input type="checkbox" checked={checked} onChange={() => toggleOrder(order.id)} className="mt-0.5 accent-wheat-500" />
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-bark-900 truncate">{order.customerName}</div>
                      <div className="text-xs font-mono text-bark-800/50">
                        {customer?.route} · {customer?.distributor} · {order.items.reduce((s, i) => s + i.quantity, 0)} units
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0" onClick={e => e.preventDefault()}>
                      <button type="button" onClick={e => { e.preventDefault(); e.stopPropagation(); changeBoxes(order, -1) }}
                        className="p-0.5 rounded hover:bg-cream-100 text-bark-800/60" aria-label="Fewer boxes"><Minus className="w-3 h-3" /></button>
                      <span className={`text-xs font-mono w-12 text-center ${boxOverride.has(order.id) ? 'text-wheat-700 font-bold' : 'text-bark-800/70'}`}>
                        {boxesFor(order)} box{boxesFor(order) !== 1 ? 'es' : ''}
                      </span>
                      <button type="button" onClick={e => { e.preventDefault(); e.stopPropagation(); changeBoxes(order, 1) }}
                        className="p-0.5 rounded hover:bg-cream-100 text-bark-800/60" aria-label="More boxes"><Plus className="w-3 h-3" /></button>
                    </div>
                  </label>
                )
              })}
              {orders.length === 0 && (
                <div className="text-center py-8 text-bark-800/40 text-sm">No orders for {date}</div>
              )}
            </div>
          </div>

          {/* Preview */}
          <div className="col-span-2">
            <h3 className="font-display text-base text-bark-900 mb-3">Preview</h3>
            <div className="flex flex-wrap gap-4">
              {selectedOrders.flatMap(order => {
                const totalUnits = order.items.reduce((s, i) => s + i.quantity, 0)
                return plansFor(order).map(plan => (
                  <StickerBox key={`${order.id}-${plan.boxNumber}`} order={order} items={plan.items} totalUnits={totalUnits}
                    boxNumber={plan.boxNumber} total={plan.total}
                    customer={customers.get(order.customerId)} date={date} forPrint={false} />
                ))
              })}
            </div>
          </div>
        </div>

        {/* ── Box sizes (how many units of each product fit in a box) ── */}
        <div className="card p-4 mt-6">
          <button type="button" onClick={() => setPanelOpen(o => !o)} className="flex items-center gap-2 font-display text-base text-bark-900">
            {panelOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
            Box sizes
          </button>
          {panelOpen && (
            <div className="mt-3">
              <p className="text-xs text-bark-800/60 mb-3">
                Units of each product that fit in one box. An order's box count adds up quantity ÷ units per box and rounds up.
                A product with no number uses {FALLBACK_UNITS_PER_BOX}. FreshDirect uses cases (12, pretzels 24); Westhampton and Fini always print 1.
              </p>
              <div className="grid grid-cols-2 gap-x-6 gap-y-1.5 max-h-[50vh] overflow-y-auto">
                {panelKeys.map(k => (
                  <div key={k} className="flex items-center justify-between gap-2">
                    <span className="text-sm text-bark-900 truncate">{k}</span>
                    <input type="number" min="0" step="0.5" value={draftValue(k)} placeholder={String(FALLBACK_UNITS_PER_BOX)}
                      onChange={e => setDraft(d => ({ ...d, [k]: e.target.value }))} className="input w-24 text-right" />
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-3 mt-4">
                <button type="button" onClick={saveTable} className="btn-primary">Save box sizes</button>
                <button type="button" onClick={resetTable} className="btn-secondary">Back to starting numbers</button>
                {saveMsg && <span className="text-xs text-bark-800/70">{saveMsg}</span>}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ── Print Area: Stickers ── */}
      {printMode === 'stickers' && (
        <div className="hidden print:block">
          {selectedOrders.flatMap(order => {
            const totalUnits = order.items.reduce((s, i) => s + i.quantity, 0)
            return plansFor(order).map(plan => (
              <StickerBox key={`${order.id}-${plan.boxNumber}`} order={order} items={plan.items} totalUnits={totalUnits}
                boxNumber={plan.boxNumber} total={plan.total}
                customer={customers.get(order.customerId)} date={date} forPrint={true} />
            ))
          })}
        </div>
      )}

      {/* ── Print Area: Checklist ── */}
      {printMode === 'checklist' && (
        <div className="checklist-print hidden print:block">
          <ChecklistPrint orders={orders} customers={customers} date={date} />
        </div>
      )}
    </AppShell>
  )
}

// ── Single Sticker (used for both preview and print) ──────────────────────────
function StickerBox({ order, items, totalUnits, boxNumber, total, customer, date, forPrint }: {
  order: Order; items: OrderItem[]; totalUnits: number; boxNumber: number; total: number
  customer?: Customer; date: string; forPrint: boolean
}) {
  // Format date as M/D/YYYY
  const d = new Date(date + 'T00:00:00')
  const displayDate = `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`

    const outerStyle: React.CSSProperties = forPrint
    ? { width: '3in', height: '2in', pageBreakAfter: 'always', pageBreakInside: 'avoid', breakInside: 'avoid', fontFamily: 'Arial, Helvetica, sans-serif', overflow: 'hidden' } as React.CSSProperties
    : { width: '300px', minHeight: '200px', border: '2px dashed #d4a96a', borderRadius: '6px', fontFamily: 'Arial, Helvetica, sans-serif', overflow: 'hidden', backgroundColor: '#fff' }
  
  const itemCount = items.length
  const boxOnly = items.length === 0 && order.items.length > 0   // an extra box of a multi-box order: no item list
  const itemFontSize = itemCount <= 3 ? 10 : itemCount <= 5 ? 8.5 : 7
  const itemPadding = itemCount <= 3 ? '2.5px 0' : itemCount <= 5 ? '1.5px 0' : '1px 0'

  return (
    <div style={outerStyle}>
      
      {/* ── Date in grey bar ── */}
      <div style={{
        backgroundColor: '#c8c8c8', color: '#111',
        padding: '1.5px 8px', fontSize: '11px', fontWeight: '700',
        letterSpacing: '0.04em',
      }}>
        {displayDate}
      </div>

      <div style={{ padding: '4px 8px' }}>
        {/* ── Customer name ── */}
        <div style={{ fontSize: '11px', fontWeight: '700', lineHeight: 1.2, color: '#111', marginBottom: '3px' }}>
                    {order.customerName}
        </div>

        {/* ── Distributor + Route, sized to actually fit a 2in label ── */}
        <div style={{ marginBottom: '4px', lineHeight: 1 }}>
          {customer?.distributor && (
            <div style={{ fontSize: '14px', fontWeight: '900', color: '#1a56b0', lineHeight: 1 }}>
              {customer.distributor}
            </div>
          )}
          {customer?.route && (
            <div style={{ fontSize: '20px', fontWeight: '900', color: '#1a56b0', lineHeight: 1.1 }}>
              {customer.route}
            </div>
          )}
        </div>

        {/* ── Divider ── */}
        <div style={{ borderTop: '1.5px solid #999', marginBottom: '3px' }} />

        {boxOnly && (
          <div style={{ textAlign: 'center', fontSize: '22px', fontWeight: '900', color: '#111', padding: '10px 0 4px' }}>
            Box {boxNumber} of {total}
          </div>
        )}

        {/* ── Items: product name + qty + slicing on same line ── */}
        {items.map((item, i) => (
          <div key={i} style={{
            display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
            fontSize: `${itemFontSize}px`, fontWeight: '700', color: '#111',
            padding: itemPadding, borderBottom: '1px solid #e8e8e8',
          }}>
            <span style={{ flex: 1, paddingRight: '8px' }}>{item.productName}</span>
            <span style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
              {item.quantity}
              {item.slicing && item.slicing !== 'No Slice' ? ` ${item.slicing}` : ''}
            </span>
          </div>
        ))}
      </div>

            {total > 1 && !boxOnly && (
        <div style={{
          textAlign: 'right', fontSize: '8px', fontWeight: '700', color: '#1a56b0',
          padding: '1px 8px', borderTop: '1px solid #ddd', marginTop: '1px',
        }}>
                      Box {boxNumber} of {total}
        </div>
      )}
    </div>
  )
}

// ── Checklist (plain-paper packing checklist, separate from the labels) ───────
function ChecklistPrint({ orders, customers, date }: {
  orders: Order[]; customers: Map<string, Customer>; date: string
}) {
  const d = new Date(date + 'T00:00:00')
  const displayDate = `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`

  const rows = orders
    .map(o => ({ order: o, customer: customers.get(o.customerId) }))
    .sort((a, b) =>
      (a.customer?.route || '').localeCompare(b.customer?.route || '') ||
      a.order.customerName.localeCompare(b.order.customerName)
    )

  const checkColumns = ['Packed']

  return (
    <div style={{ fontFamily: 'Arial, Helvetica, sans-serif', color: '#111' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '12px', borderBottom: '2px solid #1e3a5f', paddingBottom: '8px' }}>
        <div style={{ fontSize: '20px', fontWeight: '900' }}>Packing Checklist</div>
        <div style={{ fontSize: '14px', fontWeight: '700' }}>{displayDate}</div>
      </div>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
        <thead>
          <tr>
            <th style={{ textAlign: 'left', padding: '6px 4px', borderBottom: '2px solid #333' }}>Customer</th>
            <th style={{ textAlign: 'left', padding: '6px 4px', borderBottom: '2px solid #333' }}>Route</th>
            {checkColumns.map(col => (
              <th key={col} style={{ textAlign: 'center', padding: '6px 4px', borderBottom: '2px solid #333' }}>{col}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ order, customer }) => (
            <tr key={order.id}>
              <td style={{ padding: '7px 4px', borderBottom: '1px solid #ddd', fontWeight: '600' }}>{order.customerName}</td>
              <td style={{ padding: '7px 4px', borderBottom: '1px solid #ddd', color: '#1a56b0', fontWeight: '700' }}>{customer?.route || ''}</td>
              {checkColumns.map(col => (
                <td key={col} style={{ padding: '7px 4px', borderBottom: '1px solid #ddd', textAlign: 'center' }}>
                  <div style={{ width: '14px', height: '14px', border: '1.5px solid #999', margin: '0 auto' }} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && (
        <div style={{ textAlign: 'center', padding: '40px', color: '#999' }}>No orders for {displayDate}</div>
      )}
    </div>
  )
}
