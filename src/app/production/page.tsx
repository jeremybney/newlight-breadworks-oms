'use client'
import { preOpenForPhone, openOrSavePdf } from '@/lib/pdf-open'
import { useState, useEffect, useRef, useMemo } from 'react'
import AppShell from '@/components/layout/AppShell'
import { ordersService, computeProductionSummary, productsService } from '@/lib/db'
import { PRODUCTS } from '@/lib/products'
import { useProducts } from '@/lib/useProducts'
import MixLog from '@/components/MixLog'
import { checkProduction, CheckProduct } from '@/lib/productCheck'
// Products that are really the same shape/dough, just pre-sliced differently at
// the customer's request (e.g. "Milk Bread (Large)" vs "Milk Bread Large (Thick
// Sliced)"), should combine on the Shape Sheet and Slice Sheet. Rather than
// hardcoding product IDs (which can differ from what's actually in Firestore),
// this groups products by a normalized name — stripping punctuation and any
// trailing "Sliced" / "TH Sliced" / "Thick Sliced" qualifier — so it works no
// matter what ID a duplicate happens to have.
function shapeSheetMergeKey(name: string): string {
  let n = (name || '').replace(/[()]/g, ' ').trim()
  n = n.replace(/\s+(thick sliced|th sliced|sliced)\s*$/i, '').trim()
  return n.toLowerCase().replace(/\s+/g, ' ')
}

function inferForcedSliceBucket(name: string): 'thSliced' | 'sliced' | null {
  if (/thick sliced|th sliced/i.test(name)) return 'thSliced'
  if (/\bsliced\b/i.test(name)) return 'sliced'
  return null
}
import { DOUGH_CATEGORIES, Order, Customer } from '@/types'
import { customersService } from '@/lib/db'
import { format, addDays, parseISO, getDay } from 'date-fns'
import { Printer, ChevronDown, ChevronRight, Download } from 'lucide-react'
import toast from 'react-hot-toast'

type Tab = 'production' | 'slice' | 'shape' | 'bake' | 'mixlog' | 'schripps'

type ShapeRow =
  | { type: 'category'; cat: typeof DOUGH_CATEGORIES[number] }
  | { type: 'product'; product: typeof PRODUCTS[number]; orderQty: number; rounded: number; extra: number; total: number }

export default function ProductionPage() {
  const { products, categories } = useProducts()
    const { shapeSheetMergeGroups, shapeSheetMergedIds } = useMemo(() => {
    const byKey: Record<string, typeof products> = {}
    products.forEach(p => {
      const key = shapeSheetMergeKey(p.name)
      if (!byKey[key]) byKey[key] = []
      byKey[key].push(p)
    })
    const groups: Record<string, string[]> = {} // primaryId -> [secondary ids]
    const mergedIds = new Set<string>()
    Object.values(byKey).forEach(group => {
      if (group.length < 2) return
      const sorted = [...group].sort((a, b) => a.name.length - b.name.length || (a.sortOrder || 0) - (b.sortOrder || 0))
      const primary = sorted[0]
      const secondaries = sorted.slice(1).map(p => p.id)
      groups[primary.id] = secondaries
      secondaries.forEach(id => mergedIds.add(id))
    })
    return { shapeSheetMergeGroups: groups, shapeSheetMergedIds: mergedIds }
  }, [products])
    const [tab, setTab] = useState<Tab>('production')
  const [dayView, setDayView] = useState<'sun' | 'mon'>('sun')
  const [date, setDate] = useState(format(new Date(), 'yyyy-MM-dd'))
 const [customers, setCustomers] = useState<Customer[]>([])
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(new Set(DOUGH_CATEGORIES.map(c => c.id)))
  const [extraUnits, setExtraUnits] = useState<Record<string, number>>({})
  const [productData, setProductData] = useState<Record<string, any>>({})
  const [sundayOrders, setSundayOrders] = useState<Order[]>([])
  const [mondayOrders, setMondayOrders] = useState<Order[]>([])
  const [nextDayOrders, setNextDayOrders] = useState<Order[]>([])
  const printRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    customersService.getAll().then(setCustomers)
  }, [])

  useEffect(() => {
    productsService.getAll().then(setProductData)
  }, [])

  const isSaturday = getDay(parseISO(date)) === 6
  const sundayDate = format(addDays(parseISO(date), 1), 'yyyy-MM-dd')
  const mondayDate = format(addDays(parseISO(date), 2), 'yyyy-MM-dd')
  const productionRangeLabel = isSaturday ? `${sundayDate} & ${mondayDate}` : sundayDate

  useEffect(() => {
    if (isSaturday) {
      ordersService.getByDate(sundayDate).then(setSundayOrders)
      ordersService.getByDate(mondayDate).then(setMondayOrders)
    } else {
      ordersService.getByDate(sundayDate).then(setNextDayOrders)
    }
  }, [date, isSaturday, sundayDate, mondayDate])

  const effectiveOrders = isSaturday ? [...sundayOrders, ...mondayOrders] : nextDayOrders
  const activeOrders = effectiveOrders.filter(o => o.status !== 'cancelled')
  const production = computeProductionSummary(effectiveOrders)

  const activeCustomerIds = Array.from(new Set(activeOrders.map(o => o.customerId)))
  const activeCustomers = customers
    .filter(c => activeCustomerIds.includes(c.id))
    .sort((a, b) => (a.route || '').localeCompare(b.route || '') || a.name.localeCompare(b.name))

    const customerTotals: Record<string, number> = {}
  activeOrders.forEach(o => {
    const orderUnits = o.items.reduce((s, i) => s + i.quantity, 0)
    customerTotals[o.customerId] = (customerTotals[o.customerId] || 0) + orderUnits
  })
  
  // Production tab only: on Saturday, show Sunday and Monday as separate days.
  // Shape Sheet / Slice keep using the combined `production` / `activeOrders` above.
  const dayOrders = isSaturday ? (dayView === 'sun' ? sundayOrders : mondayOrders) : nextDayOrders
  const dayActiveOrders = dayOrders.filter(o => o.status !== 'cancelled')
  const dayProduction = computeProductionSummary(dayOrders)
  const dayCustomerIds = Array.from(new Set(dayActiveOrders.map(o => o.customerId)))
  const dayCustomers = customers
    .filter(c => dayCustomerIds.includes(c.id))
    .sort((a, b) => (a.route || '').localeCompare(b.route || '') || a.name.localeCompare(b.name))
  const dayCustomerTotals: Record<string, number> = {}
  dayActiveOrders.forEach(o => {
    const orderUnits = o.items.reduce((s, i) => s + i.quantity, 0)
    dayCustomerTotals[o.customerId] = (dayCustomerTotals[o.customerId] || 0) + orderUnits
  })
  const dayLabel = isSaturday ? (dayView === 'sun' ? sundayDate : mondayDate) : sundayDate

  const toggleCategory = (cat: string) => {
    setExpandedCategories(prev => {
      const next = new Set(prev)
      next.has(cat) ? next.delete(cat) : next.add(cat)
      return next
    })
  }

  function applyRounding(qty: number, productName: string): number {
    const needsRounding = /\bBuns?\b|\bRolls?\b/i.test(productName)
    if (!needsRounding || qty === 0) return qty
    return Math.ceil(qty / 12) * 12
  }

  function isSchrippsProduct(productId: string): boolean {
  return productData[productId]?.isSchripps === true
}

      const sliceSummary: Record<string, { thSliced: number; sliced: number }> = {}
  activeOrders.forEach(order => {
    order.items.forEach(item => {
      const primaryId = Object.entries(shapeSheetMergeGroups).find(([, ids]) => ids.includes(item.productId))?.[0]
      const targetId = primaryId || item.productId
      const itemProduct = products.find(p => p.id === item.productId)
      const forcedBucket = shapeSheetMergedIds.has(item.productId) && itemProduct
        ? inferForcedSliceBucket(itemProduct.name)
        : null
      const s = item.slicing
      const bucket: 'thSliced' | 'sliced' | null =
        forcedBucket || (s === 'TH Sliced' ? 'thSliced' : (s && s !== 'No Slice' ? 'sliced' : null))
      if (!bucket) return
      if (!sliceSummary[targetId]) sliceSummary[targetId] = { thSliced: 0, sliced: 0 }
      sliceSummary[targetId][bucket] += item.quantity
    })
  })

  // Production check: ordered items that will not be on the Shape Sheet (also means they are not on what the bakers shape).
  const productCheckIssues = Object.keys(productData).length === 0 ? [] : checkProduction(activeOrders, (id): CheckProduct | undefined => {
    const p = products.find(x => x.id === id)
    const d = productData[id]
    if (!p && !d) return undefined
    if (!p) return { id, category: d?.category, isSchripps: d?.isSchripps, active: false }
    return { id, name: p.name, category: p.category, active: p.active, isSchripps: d?.isSchripps ?? p.isSchripps }
  })

  const totalThSliced = Object.values(sliceSummary).reduce((s, v) => s + v.thSliced, 0)
  const totalSliced = Object.values(sliceSummary).reduce((s, v) => s + v.sliced, 0)

    const shapeSheetRows: ShapeRow[] = DOUGH_CATEGORIES.flatMap(cat => {
    const catProducts = products.filter(p => {
      if (p.category !== cat.id || !p.active || isSchrippsProduct(p.id) || shapeSheetMergedIds.has(p.id)) return false
      const mergedIds = shapeSheetMergeGroups[p.id] || []
      return [p.id, ...mergedIds].some(id => production[id])
    })
    if (!catProducts.length) return []
    return [
      { type: 'category' as const, cat },
      ...catProducts.map(product => {
        const mergedIds = shapeSheetMergeGroups[product.id] || []
        const orderQty = [product.id, ...mergedIds].reduce((s, id) => s + (production[id]?.total || 0), 0)
        const rounded = applyRounding(orderQty, product.name)
        const extra = extraUnits[product.id] || 0
        const total = rounded + extra
        return { type: 'product' as const, product, orderQty, rounded, extra, total }
      })
    ]
  })
  const shapeSheetTotal = shapeSheetRows
    .filter((r): r is Extract<ShapeRow, { type: 'product' }> => r.type === 'product')
    .reduce((s, r) => s + r.total, 0)

    // ── Bake Sheet (deck oven) ───────────────────────────────────────────────
  // Which products the deck oven tender bakes, and the section each one sits in.
  // Edit the rules here if a product needs to be added to or removed from the sheet.
  function bakeSection(p: { name: string; category: string }): string | null {
    const n = p.name.toLowerCase()
    if (p.category === 'BOULE') return 'Sourdough Boules & Batards'
    if (p.category === 'MULTIGRAIN' && /batard/.test(n)) return 'Multigrain Batard'
    if (p.category === 'SEMOLINA' && (/batard/.test(n) || n.trim() === 'semolina')) return 'Semolina'
    if (/24\s*("|in|inch)?\s*italian\s+baguette/.test(n)) return '24" Italian Baguette'
    if (/ciabatta/.test(n) && /\blarge\b/.test(n)) return 'Large Ciabatta'
    return null
  }
  const bakeSectionOrder = ['Sourdough Boules & Batards', 'Multigrain Batard', 'Semolina', '24" Italian Baguette', 'Large Ciabatta']
  type BakeRow = { type: 'group'; label: string } | { type: 'product'; name: string; total: number }
  const bakeRows: BakeRow[] = (() => {
    const bySection: Record<string, { name: string; total: number }[]> = {}
    shapeSheetRows.forEach(r => {
      if (r.type !== 'product' || r.orderQty <= 0) return
      const sec = bakeSection(r.product)
      if (!sec) return
      if (!bySection[sec]) bySection[sec] = []
      bySection[sec].push({ name: r.product.name, total: r.orderQty })
    })
    return bakeSectionOrder.flatMap(sec =>
      bySection[sec]
        ? [{ type: 'group' as const, label: sec }, ...bySection[sec].map(x => ({ type: 'product' as const, ...x }))]
        : []
    )
  })()
  const bakeTotal = bakeRows.reduce((sum, r) => sum + (r.type === 'product' ? r.total : 0), 0)

  async function downloadBakePDF() {
    const w = preOpenForPhone()
    const { jsPDF } = await import('jspdf')
    await import('jspdf-autotable')
    const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'letter' })
    const pageW = doc.internal.pageSize.getWidth()
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(16)
    doc.text('Bake Sheet — Deck Oven', 40, 38)
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(11)
    doc.text(`Bake date: ${date}`, pageW - 40, 38, { align: 'right' })
    doc.setFontSize(9)
    doc.text(`For deliveries: ${productionRangeLabel}`, pageW - 40, 52, { align: 'right' })
    doc.setLineWidth(0.5)
    doc.line(40, 58, pageW - 40, 58)
    const body: any[] = []
    bakeRows.forEach(row => {
      if (row.type === 'group') {
        body.push([{ content: row.label.toUpperCase(), colSpan: 3, styles: { fontStyle: 'bold', fillColor: [240, 240, 240], textColor: [40, 40, 40], fontSize: 11 } }])
      } else {
        body.push([row.name, { content: row.total, styles: { fontStyle: 'bold', halign: 'center', fontSize: 18 } }, ''])
      }
    })
    if (!bakeRows.length) body.push([{ content: 'Nothing to bake for this date', colSpan: 3, styles: { halign: 'center' } }])
    ;(doc as any).autoTable({
      startY: 68,
      head: [[
        { content: 'PRODUCT', styles: { fillColor: [45, 31, 14], textColor: [245, 234, 216], fontStyle: 'bold' } },
        { content: 'QTY', styles: { fillColor: [196, 148, 58], textColor: 255, fontStyle: 'bold', halign: 'center' } },
        { content: 'DONE', styles: { fillColor: [45, 31, 14], textColor: [245, 234, 216], fontStyle: 'bold', halign: 'center' } },
      ]],
      body,
      columnStyles: { 0: { cellWidth: 330 }, 1: { cellWidth: 90, halign: 'center' }, 2: { cellWidth: 90 } },
      bodyStyles: { fontSize: 13, cellPadding: 8, minCellHeight: 30 },
      margin: { left: 40, right: 40 },
      alternateRowStyles: { fillColor: [252, 252, 252] },
    })
    openOrSavePdf(doc, `BakeSheet_${date}.pdf`, w)
  }

  function buildSchrippsQty(orderList: Order[]): Record<string, number> {
  const qty: Record<string, number> = {}
  orderList.filter(o => o.status !== 'cancelled').forEach(order => {
    order.items.forEach(item => {
      if (isSchrippsProduct(item.productId)) {
        qty[item.productId] = (qty[item.productId] || 0) + item.quantity
      }
    })
  })
  return qty
}

  const schrippsQty = isSaturday
    ? (() => {
        const sunQty = buildSchrippsQty(sundayOrders)
        const monQty = buildSchrippsQty(mondayOrders)
        const combined: Record<string, number> = { ...sunQty }
        Object.entries(monQty).forEach(([id, qty]) => {
          combined[id] = (combined[id] || 0) + qty
        })
        return combined
      })()
    : buildSchrippsQty(nextDayOrders)

  const schrippsOrderItems = Object.entries(schrippsQty)
    .filter(([_, qty]) => qty > 0)
    .map(([productId, qty]) => {
      const data = productData[productId]
      const orderItem = activeOrders.flatMap(o => o.items).find(i => i.productId === productId)
      return {
        productId,
        name: orderItem?.productName || productId,
        code: data?.schrippsCode || '',
        qty,
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))

  async function downloadSlicePDF() {
    const w = preOpenForPhone()
    const { jsPDF } = await import('jspdf')
    await import('jspdf-autotable')
    const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'letter' })
    const pageW = doc.internal.pageSize.getWidth()
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(13)
    doc.text('Newlight Breadworks — Slice Sheet', 40, 36)
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(10)
    doc.text(date, pageW - 40, 36, { align: 'right' })
    doc.setLineWidth(0.5)
    doc.line(40, 42, pageW - 40, 42)
    const body: any[] = []
    DOUGH_CATEGORIES.forEach(cat => {
      const catProducts = products.filter(p => p.category === cat.id && p.active && sliceSummary[p.id] && !shapeSheetMergedIds.has(p.id))
      if (!catProducts.length) return
      body.push([{ content: cat.label, colSpan: 3, styles: { fontStyle: 'bold', fillColor: [240, 240, 240], textColor: [40, 40, 40], fontSize: 9 } }])
      catProducts.forEach(p => {
        const s = sliceSummary[p.id]
        body.push([p.name, s.thSliced > 0 ? s.thSliced : '', s.sliced > 0 ? s.sliced : ''])
      })
    })
    body.push([
      { content: 'TOTAL', styles: { fontStyle: 'bold', fillColor: [230, 235, 245] } },
      { content: totalThSliced || '', styles: { fontStyle: 'bold', fillColor: [230, 235, 245], halign: 'center' } },
      { content: totalSliced || '', styles: { fontStyle: 'bold', fillColor: [230, 235, 245], halign: 'center' } }
    ])
    ;(doc as any).autoTable({
      startY: 52,
      head: [[
        { content: date, styles: { fillColor: [30, 58, 95], textColor: 255, fontSize: 11, fontStyle: 'bold' } },
        { content: 'TH SLICED', styles: { fillColor: [44, 82, 130], textColor: 255, halign: 'center', fontStyle: 'bold' } },
        { content: 'SLICED', styles: { fillColor: [44, 82, 130], textColor: 255, halign: 'center', fontStyle: 'bold' } }
      ]],
      body,
      columnStyles: { 0: { cellWidth: 300 }, 1: { cellWidth: 100, halign: 'center' }, 2: { cellWidth: 100, halign: 'center' } },
      bodyStyles: { fontSize: 10, cellPadding: 5 },
      margin: { left: 40, right: 40 },
      alternateRowStyles: { fillColor: [252, 252, 252] },
    })
  openOrSavePdf(doc, `ShapeSheet_${date}.pdf`, w)
  }

  async function downloadShapePDF() {
    const w = preOpenForPhone()
    const { jsPDF } = await import('jspdf')
    await import('jspdf-autotable')
    const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'letter' })
    const pageW = doc.internal.pageSize.getWidth()
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(13)
    doc.text('Newlight Breadworks — Shape Sheet', 40, 36)
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(10)
    doc.text(date, pageW - 40, 36, { align: 'right' })
    doc.setLineWidth(0.5)
    doc.line(40, 42, pageW - 40, 42)
    const body: any[] = []
    shapeSheetRows.forEach(row => {
      if (row.type === 'category') {
        body.push([{ content: row.cat.label, colSpan: 3, styles: { fontStyle: 'bold', fillColor: [240, 240, 240], textColor: [40, 40, 40], fontSize: 9 } }])
      } else {
        const weight = productData[row.product.id]?.unitWeight ? `${productData[row.product.id].unitWeight}g` : '—'
        body.push([row.product.name, weight, { content: row.total, styles: { fontStyle: 'bold', halign: 'center' } }])
      }
    })
    body.push([
      { content: 'TOTAL UNITS', colSpan: 2, styles: { fontStyle: 'bold', fillColor: [45, 31, 14], textColor: [245, 234, 216] } },
      { content: shapeSheetTotal, styles: { fontStyle: 'bold', fillColor: [196, 148, 58], textColor: 255, halign: 'center', fontSize: 12 } }
    ])
    ;(doc as any).autoTable({
      startY: 52,
      head: [[
        { content: 'PRODUCT', styles: { fillColor: [45, 31, 14], textColor: [245, 234, 216], fontStyle: 'bold' } },
        { content: 'WEIGHT', styles: { fillColor: [45, 31, 14], textColor: [245, 234, 216], fontStyle: 'bold', halign: 'center' } },
        { content: 'TOTAL', styles: { fillColor: [196, 148, 58], textColor: 255, fontStyle: 'bold', halign: 'center' } }
      ]],
      body,
      columnStyles: { 0: { cellWidth: 300 }, 1: { cellWidth: 100, halign: 'center' }, 2: { cellWidth: 100, halign: 'center' } },
      bodyStyles: { fontSize: 10, cellPadding: 5 },
      margin: { left: 40, right: 40 },
      alternateRowStyles: { fillColor: [252, 252, 252] },
    })
    openOrSavePdf(doc, `ShapeSheet_${date}.pdf`, w)
  }

  return (
    <AppShell>
      <div className="max-w-full">
        {/* Header */}
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between mb-4 no-print">
          <div>
            <h1 className="section-header">Production Sheet</h1>
            <p className="text-bark-800/60 text-sm">Daily production overview for bakers</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <input type="date" value={date} onChange={e => setDate(e.target.value)} className="input w-44" />
            {tab === 'slice' && (
              <button onClick={downloadSlicePDF} className="btn-secondary flex items-center gap-2">
                <Download className="w-4 h-4" /> Download Slice PDF
              </button>
            )}
            {tab === 'shape' && (
              <button onClick={downloadShapePDF} className="btn-secondary flex items-center gap-2">
                <Download className="w-4 h-4" /> Download Shape PDF
              </button>
            )}
            {tab === 'bake' && (
              <button onClick={downloadBakePDF} className="btn-secondary flex items-center gap-2">
                <Download className="w-4 h-4" /> Download Bake PDF
              </button>
            )}
            {(tab === 'production' || tab === 'schripps' || tab === 'bake') && (
              <button onClick={() => window.print()} className="btn-secondary flex items-center gap-2">
                <Printer className="w-4 h-4" /> Print
              </button>
            )}
          </div>
        </div>

        {productCheckIssues.length > 0 && (
          <div className="no-print mb-4 rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900">
            <div className="font-semibold mb-1">⚠ Production check: {productCheckIssues.length} ordered item{productCheckIssues.length > 1 ? 's' : ''} will not match the Shape Sheet</div>
            <ul className="list-disc ml-5 space-y-1">
              {productCheckIssues.map(i => (
                <li key={i.kind + i.productId}>
                  <b>{i.productName}</b> ({i.qty}) for {i.customers.join(', ')}. <span className="opacity-80">{i.reason}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Tabs */}
        <div className="flex gap-0 mb-6 no-print border-b border-wheat-400/30 overflow-x-auto">
          {(['production', 'slice', 'shape', 'bake', 'mixlog', 'schripps'] as Tab[]).map(t => (
            <button
              key={t}
              onClick={() => setTab(t)}
              style={{
                padding: '12px 16px', whiteSpace: 'nowrap', flexShrink: 0,
                fontSize: '14px',
                fontWeight: 500,
                borderBottom: tab === t ? '2px solid #c4943a' : '2px solid transparent',
                color: tab === t ? '#1a0f00' : '#7a6040',
                background: 'none',
                cursor: 'pointer',
                marginBottom: '-1px',
                textTransform: 'capitalize',
              }}
            >
              {t === 'slice' ? '✂ Slice' : t === 'shape' ? '📋 Shape Sheet' : t === 'bake' ? '🔥 Bake Sheet' : t === 'mixlog' ? '🥣 Mix Log' : t === 'schripps' ? '🥐 Schripps Order' : '🍞 Production'}
            </button>
          ))}
        </div>

        {/* Print Header */}
        <div className="hidden print:block mb-4">
          <div style={{ fontFamily: 'Arial, sans-serif', fontSize: '13px', fontWeight: 'bold', display: 'flex', justifyContent: 'space-between' }}>
            <span>Newlight Breadworks — {tab === 'slice' ? 'Slice Sheet' : tab === 'shape' ? 'Shape Sheet' : tab === 'bake' ? 'Bake Sheet (Deck Oven)' : tab === 'schripps' ? 'Schripps Order' : 'Production Sheet'}</span>
            <span>{tab === 'production' ? `Delivery ${dayLabel}` : date}</span>
          </div>
          <hr style={{ marginTop: '4px', borderColor: '#2d1f0e' }} />
        </div>
        {tab === 'mixlog' && <MixLog date={date} />}
        {/* ── PRODUCTION TAB ── */}
        {tab === 'production' && (
          <>
            {isSaturday && (
              <div className="flex gap-2 mb-3 no-print">
                {([['sun', 'Sunday', sundayDate], ['mon', 'Monday', mondayDate]] as const).map(([key, name, d]) => (
                  <button key={key} onClick={() => setDayView(key)}
                    className={dayView === key ? 'btn-primary' : 'btn-secondary'}>
                    {name} ({d})
                  </button>
                ))}
              </div>
            )}
            <div className="grid grid-cols-4 gap-3 mb-6 no-print">
              <StatCard label="Total Orders" value={dayActiveOrders.length.toString()} />
              <StatCard label="Customers" value={dayCustomers.length.toString()} />
              <StatCard label="Total Items" value={dayActiveOrders.reduce((s, o) => s + o.items.reduce((s2, i) => s2 + i.quantity, 0), 0).toString()} />
              <StatCard label="Revenue" value={'$' + dayActiveOrders.reduce((s, o) => s + o.totalAmount, 0).toFixed(2)} />
            </div>
            <div ref={printRef} className="card overflow-hidden">
              <div className="overflow-x-auto">
                <table className="table-base min-w-max">
                  <thead>
                    <tr>
                      <th className="sticky left-0 bg-cream-200 z-10 min-w-[200px]">Product</th>
                      <th className="bg-bark-900 text-cream-50 text-center min-w-[60px]">TOTAL</th>
                      {dayCustomers.map((c, idx) => (
  <th key={c.id} className={`text-center min-w-[140px] ${idx % 2 === 1 ? 'bg-cream-100' : ''}`}>
    <div className="whitespace-normal leading-tight">{c.name}</div>
    <div className="text-wheat-500 font-mono text-[10px] font-normal">{c.route}</div>
    <div className="text-cream-50 bg-bark-800 font-mono text-[10px] font-bold rounded px-1 mt-1 inline-block">{dayCustomerTotals[c.id] || 0} units</div>
  </th>
))}
                    </tr>
                  </thead>
                  <tbody>
                      {[...categories].filter(c => c.active !== false).sort((a, b) => a.sortOrder - b.sortOrder).map(cat => {
                      const catProducts = products.filter(p => p.category === cat.id && p.active).filter(p => dayProduction[p.id])
                      if (!catProducts.length) return null
                      const isExpanded = expandedCategories.has(cat.id)
                      const catTotal = catProducts.reduce((s, p) => s + (production[p.id]?.total || 0), 0)
                      return [
                        <tr key={`cat-${cat.id}`}>
                          <td className="sticky left-0 z-10 cursor-pointer font-display text-sm py-2"
                            style={{ backgroundColor: cat.color + '30' }}
                            onClick={() => toggleCategory(cat.id)}
                            colSpan={2 + dayCustomers.length}>
                            <div className="flex items-center gap-2">
                              {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                              <span className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: cat.color }} />
                              <span>{cat.label}</span>
                              <span className="font-mono text-xs text-bark-800/60 ml-1">({catTotal})</span>
                            </div>
                          </td>
                        </tr>,
                        ...(isExpanded ? catProducts.map(product => {
                          const prodData = dayProduction[product.id]
                          return (
                            <tr key={product.id}>
                              <td className="sticky left-0 bg-white z-10 pl-8 text-xs">{product.name}</td>
                              <td className="text-center font-mono font-bold text-bark-900 bg-cream-100">{prodData?.total || ''}</td>
                              {dayCustomers.map((c, idx) => {
  const cData = prodData?.byCustomer?.[c.id]
  return (
    <td key={c.id} className={`text-center text-xs font-mono ${idx % 2 === 1 ? 'bg-cream-100' : ''}`}>
                                    {cData ? (
                                      <div>
                                        <span className="font-semibold text-bark-900">{cData.qty}</span>
                                        {cData.slicing && <div className="text-sage-600 text-[10px] leading-tight">{cData.slicing}</div>}
                                      </div>
                                    ) : ''}
                                  </td>
                                )
                              })}
                            </tr>
                          )
                        }) : [])
                      ]
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}

        {/* ── SLICE TAB ── */}
        {tab === 'slice' && (
          <div>
            <div className="grid grid-cols-3 gap-3 mb-6 no-print">
              <StatCard label="Products Needing Slicing" value={Object.keys(sliceSummary).length.toString()} />
              <StatCard label="TH Sliced Total" value={totalThSliced.toString()} />
              <StatCard label="Sliced Total" value={totalSliced.toString()} />
            </div>
            {Object.keys(sliceSummary).length === 0 ? (
              <div className="card text-center py-16 text-bark-800/40">
                <p className="font-display text-lg">No sliced items for {productionRangeLabel}</p>
                <p className="text-sm mt-1">Sliced orders will appear here once submitted</p>
              </div>
            ) : (
              <div className="card overflow-hidden print:shadow-none print:border-0 print-full-width">
                <div className="overflow-x-auto">
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontFamily: 'Arial, sans-serif', fontSize: '12px' }}>
                    <thead>
                      <tr>
                        <th style={{ backgroundColor: '#1e3a5f', color: 'white', padding: '12px 16px', textAlign: 'left', fontSize: '16px', fontWeight: 'bold', minWidth: '260px' }}>
                          {(() => {
                            const d = new Date(date + 'T00:00:00')
                            return `${(d.getMonth()+1).toString().padStart(2,'0')}/${d.getDate().toString().padStart(2,'0')}/${d.getFullYear()}`
                          })()}
                        </th>
                        <th style={{ backgroundColor: '#2c5282', color: 'white', padding: '12px 24px', textAlign: 'center', fontSize: '14px', fontWeight: 'bold', minWidth: '120px' }}>TH SLICED</th>
                        <th style={{ backgroundColor: '#2c5282', color: 'white', padding: '12px 24px', textAlign: 'center', fontSize: '14px', fontWeight: 'bold', minWidth: '120px' }}>SLICED</th>
                      </tr>
                    </thead>
                    <tbody>
                      {DOUGH_CATEGORIES.map(cat => {
                        const catProducts = products.filter(p => p.category === cat.id && p.active && sliceSummary[p.id] && !shapeSheetMergedIds.has(p.id))
                        if (!catProducts.length) return null
                        return [
                          <tr key={`cat-${cat.id}`} style={{ backgroundColor: cat.color + '20' }}>
                            <td colSpan={3} style={{ padding: '6px 16px', fontWeight: 'bold', fontSize: '12px', textTransform: 'uppercase', letterSpacing: '0.08em', color: '#2d3748', borderTop: `3px solid ${cat.color}` }}>
                              <span style={{ display: 'inline-block', width: '10px', height: '10px', backgroundColor: cat.color, borderRadius: '2px', marginRight: '8px', verticalAlign: 'middle' }} />
                              {cat.label}
                            </td>
                          </tr>,
                          ...catProducts.map((product, idx) => {
                            const s = sliceSummary[product.id]
                            return (
                              <tr key={product.id} style={{ backgroundColor: idx % 2 === 0 ? '#ffffff' : '#f7fafc' }}>
                                <td style={{ padding: '8px 16px 8px 32px', fontSize: '14px', color: '#1a202c', borderBottom: '1px solid #e2e8f0' }}>{product.name}</td>
                                <td style={{ textAlign: 'center', fontWeight: 'bold', fontSize: '20px', color: '#1a202c', borderBottom: '1px solid #e2e8f0', borderLeft: '1px solid #e2e8f0', padding: '8px' }}>{s.thSliced > 0 ? s.thSliced : ''}</td>
                                <td style={{ textAlign: 'center', fontWeight: 'bold', fontSize: '20px', color: '#1a202c', borderBottom: '1px solid #e2e8f0', borderLeft: '1px solid #e2e8f0', padding: '8px' }}>{s.sliced > 0 ? s.sliced : ''}</td>
                              </tr>
                            )
                          })
                        ]
                      })}
                      <tr style={{ backgroundColor: '#edf2f7', borderTop: '3px solid #2d3748' }}>
                        <td style={{ padding: '10px 16px', fontWeight: 'bold', fontSize: '14px' }}>TOTAL</td>
                        <td style={{ textAlign: 'center', fontWeight: 'bold', fontSize: '22px', borderLeft: '1px solid #cbd5e0', padding: '10px' }}>{totalThSliced || ''}</td>
                        <td style={{ textAlign: 'center', fontWeight: 'bold', fontSize: '22px', borderLeft: '1px solid #cbd5e0', padding: '10px' }}>{totalSliced || ''}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

                {/* ── BAKE SHEET TAB (deck oven) ── */}
        {tab === 'bake' && (
          <div>
            <div className="no-print mb-4 p-3 rounded-lg bg-wheat-100 border border-wheat-300 text-sm text-bark-800/70">
              🔥 Deck oven bake list for {date} (deliveries {productionRangeLabel}). Quantities are straight from the orders, the same counts as the labels.
            </div>
            {bakeRows.length === 0 ? (
              <div className="card text-center py-16 text-bark-800/40">
                <p className="font-display text-lg">Nothing to bake for {productionRangeLabel}</p>
                <p className="text-sm mt-1">Orders will appear here once submitted</p>
              </div>
            ) : (
              <div className="card overflow-hidden">
                <table style={{ width: '100%', borderCollapse: 'collapse', fontFamily: 'Arial, sans-serif' }}>
                  <thead>
                    <tr>
                      <th style={{ backgroundColor: '#2d1f0e', color: '#f5ead8', padding: '8px 12px', textAlign: 'left', fontSize: '12px', fontWeight: 'bold' }}>PRODUCT</th>
                      <th style={{ backgroundColor: '#c4943a', color: 'white', padding: '8px 12px', textAlign: 'center', fontSize: '12px', fontWeight: 'bold', width: '90px' }}>QTY</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bakeRows.map((row, idx) =>
                      row.type === 'group' ? (
                        <tr key={`g-${row.label}`} style={{ backgroundColor: '#f0ece4' }}>
                          <td colSpan={2} style={{ padding: '6px 12px', fontWeight: 'bold', fontSize: '12px', textTransform: 'uppercase', letterSpacing: '0.08em', color: '#2d3748', borderTop: '2px solid #c4943a' }}>{row.label}</td>
                        </tr>
                      ) : (
                        <tr key={`p-${idx}`} style={{ backgroundColor: idx % 2 === 0 ? '#ffffff' : '#faf8f5' }}>
                          <td style={{ padding: '10px 12px', fontSize: '16px', color: '#1a202c', borderBottom: '1px solid #e2e8f0' }}>{row.name}</td>
                          <td style={{ textAlign: 'center', fontWeight: 'bold', fontSize: '22px', color: '#1a0f00', borderBottom: '1px solid #e2e8f0', borderLeft: '1px solid #e2e8f0', padding: '8px', backgroundColor: '#fdf6ec' }}>{row.total}</td>
                        </tr>
                      )
                    )}
                    <tr style={{ backgroundColor: '#2d1f0e' }}>
                      <td style={{ padding: '10px 12px', fontWeight: 'bold', fontSize: '12px', color: '#f5ead8' }}>TOTAL UNITS</td>
                      <td style={{ textAlign: 'center', fontWeight: 'bold', fontSize: '20px', color: '#c4943a', padding: '8px' }}>{bakeTotal}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* ── SHAPE SHEET TAB ── */}
        {tab === 'shape' && (
          <div>
            <div className="no-print mb-4 p-3 rounded-lg bg-wheat-100 border border-wheat-300 text-sm text-bark-800/70">
              💡 Enter any extra units to add on top of orders before downloading. Buns and rolls are automatically rounded up to the nearest dozen.
            </div>
            {shapeSheetRows.filter(r => r.type === 'product').length === 0 ? (
              <div className="card text-center py-16 text-bark-800/40">
                <p className="font-display text-lg">No production for {productionRangeLabel}</p>
                <p className="text-sm mt-1">Orders will appear here once submitted</p>
              </div>
            ) : (
              <>
              <div className="card overflow-hidden hidden md:block">
                <div className="overflow-x-auto">
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontFamily: 'Arial, sans-serif' }}>
                    <thead>
                      <tr>
                        <th style={{ backgroundColor: '#2d1f0e', color: '#f5ead8', padding: '6px 10px', textAlign: 'left', fontSize: '11px', fontWeight: 'bold', minWidth: '260px' }}>PRODUCT</th>
                        <th style={{ backgroundColor: '#2d1f0e', color: '#f5ead8', padding: '6px 10px', textAlign: 'center', fontSize: '11px', fontWeight: 'bold', minWidth: '90px' }}>WEIGHT</th>
                        <th style={{ backgroundColor: '#2d1f0e', color: '#f5ead8', padding: '6px 10px', textAlign: 'center', fontSize: '11px', fontWeight: 'bold', minWidth: '80px' }} className="no-print">ORDERS</th>
                        <th style={{ backgroundColor: '#2d1f0e', color: '#f5ead8', padding: '6px 10px', textAlign: 'center', fontSize: '11px', fontWeight: 'bold', minWidth: '90px' }} className="no-print">+ EXTRA</th>
                        <th style={{ backgroundColor: '#c4943a', color: 'white', padding: '6px 10px', textAlign: 'center', fontSize: '11px', fontWeight: 'bold', minWidth: '80px' }}>TOTAL</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shapeSheetRows.map((row, idx) => {
                        if (row.type === 'category') {
                          return (
                            <tr key={`cat-${row.cat.id}`} style={{ backgroundColor: row.cat.color + '15' }}>
                              <td colSpan={5} style={{ padding: '3px 10px', fontWeight: 'bold', fontSize: '10px', textTransform: 'uppercase', letterSpacing: '0.1em', color: '#2d3748', borderTop: `2px solid ${row.cat.color}` }}>
                                {row.cat.label}
                              </td>
                            </tr>
                          )
                        }
                        const { product, orderQty, rounded, extra, total } = row
                        const wasRounded = rounded > orderQty
                        return (
                          <tr key={product.id} style={{ backgroundColor: idx % 2 === 0 ? '#ffffff' : '#faf8f5' }}>
                            <td style={{ padding: '3px 10px 3px 20px', fontSize: '11px', color: '#1a202c', borderBottom: '1px solid #e2e8f0' }}>{product.name}</td>
                            <td style={{ textAlign: 'center', fontSize: '11px', color: '#718096', borderBottom: '1px solid #e2e8f0', borderLeft: '1px solid #e2e8f0', padding: '3px 8px', fontFamily: 'monospace' }}>
                              {productData[product.id]?.unitWeight ? `${productData[product.id].unitWeight}g` : '—'}
                            </td>
                            <td style={{ textAlign: 'center', fontSize: '11px', color: '#4a5568', borderBottom: '1px solid #e2e8f0', borderLeft: '1px solid #e2e8f0', padding: '3px 8px', fontFamily: 'monospace' }} className="no-print">
                              {wasRounded ? (
                                <span title={`${orderQty} orders → rounded up to ${rounded}`}>
                                  {rounded}<span style={{ fontSize: '10px', color: '#a0aec0', marginLeft: '2px' }}>↑</span>
                                </span>
                              ) : orderQty}
                            </td>
                            <td style={{ textAlign: 'center', borderBottom: '1px solid #e2e8f0', borderLeft: '1px solid #e2e8f0', padding: '2px 8px' }} className="no-print">
                              <input
                                type="number"
                                min="0"
                                value={extra || ''}
                                placeholder="0"
                                onChange={e => setExtraUnits(prev => ({ ...prev, [product.id]: parseInt(e.target.value) || 0 }))}
                                style={{ width: '60px', textAlign: 'center', padding: '2px', border: '1px solid #e2e8f0', borderRadius: '4px', fontSize: '11px', fontFamily: 'monospace' }}
                              />
                            </td>
                            <td style={{ textAlign: 'center', fontWeight: 'bold', fontSize: '16px', color: '#1a0f00', borderBottom: '1px solid #e2e8f0', borderLeft: '1px solid #e2e8f0', padding: '3px 8px', backgroundColor: '#fdf6ec' }}>{total}</td>
                          </tr>
                        )
                      })}
                      <tr style={{ backgroundColor: '#2d1f0e' }}>
                        <td colSpan={3} style={{ padding: '8px 10px', fontWeight: 'bold', fontSize: '11px', color: '#f5ead8' }}>TOTAL UNITS</td>
                        <td className="no-print" style={{ borderLeft: '1px solid #4a3520' }} />
                        <td style={{ textAlign: 'center', fontWeight: 'bold', fontSize: '18px', color: '#c4943a', borderLeft: '1px solid #4a3520', padding: '8px' }}>{shapeSheetTotal}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Phone layout */}
              <div className="md:hidden">
                {shapeSheetRows.map(row => {
                  if (row.type === 'category') {
                    return (
                      <div key={`m-cat-${row.cat.id}`} className="pt-5 pb-1 text-xs font-bold uppercase tracking-widest text-bark-800/70"
                        style={{ borderBottom: `2px solid ${row.cat.color}` }}>
                        {row.cat.label}
                      </div>
                    )
                  }
                  const { product, orderQty, rounded, extra, total } = row
                  const w = productData[product.id]?.unitWeight
                  return (
                    <div key={product.id} className="flex items-center gap-3 py-3 border-b border-cream-200">
                      <div className="flex-1 min-w-0">
                        <div className="text-base font-medium text-bark-900 leading-tight">{product.name}</div>
                        <div className="text-xs text-bark-800/50 font-mono mt-0.5">
                          {w ? `${w}g · ` : ''}orders {rounded > orderQty ? `${orderQty} → ${rounded}` : orderQty}
                        </div>
                      </div>
                      <input
                        type="number" inputMode="numeric" min="0"
                        value={extra || ''} placeholder="+0"
                        onChange={e => setExtraUnits(prev => ({ ...prev, [product.id]: parseInt(e.target.value) || 0 }))}
                        style={{ width: '64px', height: '44px', textAlign: 'center', border: '1px solid #d9cdb8', borderRadius: '8px', fontSize: '16px' }}
                      />
                      <div className="w-14 text-right text-2xl font-bold text-bark-900">{total}</div>
                    </div>
                  )
                })}
                <div className="flex items-center justify-between mt-4 px-4 py-3 rounded-lg bg-bark-900">
                  <span className="text-cream-50 font-bold text-sm">TOTAL UNITS</span>
                  <span className="text-wheat-400 font-bold text-2xl">{shapeSheetTotal}</span>
                </div>
              </div>
              </>
            )}
          </div>
        )}

        {/* ── SCHRIPPS ORDER TAB ── */}

        {/* ── SCHRIPPS ORDER TAB ── */}
        {tab === 'schripps' && (
          <div>
            <div className="no-print mb-4 flex items-center justify-between">
              <div className="p-3 rounded-lg bg-blue-50 border border-blue-200 text-sm text-blue-800 flex-1 mr-3">
                {isSaturday
                  ? `📦 Saturday order — combining Sunday (${sundayDate}) + Monday (${mondayDate}) orders`
                  : `📦 Daily Schripps order for ${sundayDate}`}
              </div>
              <button
                onClick={() => {
                  const d = new Date(date + 'T00:00:00')
                  const formatted = `${(d.getMonth()+1).toString().padStart(2,'0')}.${d.getDate().toString().padStart(2,'0')}`
                  const tableRows = schrippsOrderItems.map(item =>
                    `<tr><td style="padding:6px 12px;border:1px solid #ccc;">${item.name}</td><td style="padding:6px 12px;border:1px solid #ccc;font-weight:bold;">${item.code || '—'}</td><td style="padding:6px 12px;border:1px solid #ccc;text-align:center;">${item.qty}</td><td style="padding:6px 12px;border:1px solid #ccc;">pc</td></tr>`
                  ).join('')
                  const html = `<p>Hello,</p><p>Please see our order ${formatted} below:</p><table style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:14px;"><thead><tr><th style="padding:6px 12px;border:1px solid #ccc;background:#f5f5f5;text-align:left;">PRODUCT</th><th style="padding:6px 12px;border:1px solid #ccc;background:#f5f5f5;text-align:left;">CODE</th><th style="padding:6px 12px;border:1px solid #ccc;background:#f5f5f5;text-align:left;">QUANTITY</th><th style="padding:6px 12px;border:1px solid #ccc;background:#f5f5f5;text-align:left;">UNIT</th></tr></thead><tbody>${tableRows}</tbody></table><p>Best,<br>Newlight Breadworks Team</p>`
                  const blob = new Blob([html], { type: 'text/html' })
                  const item = new ClipboardItem({ 'text/html': blob })
                  navigator.clipboard.write([item])
                  toast.success('Email copied to clipboard!')
                }}
                className="btn-secondary flex items-center gap-2 text-sm whitespace-nowrap"
              >
                📋 Copy as Email
              </button>
            </div>
            {schrippsOrderItems.length === 0 ? (
              <div className="card text-center py-16 text-bark-800/40">
                <p className="font-display text-lg">No Schripps products ordered for {productionRangeLabel}</p>
                <p className="text-sm mt-1">Schripps items will appear here once orders are placed</p>
              </div>
            ) : (
              <div className="card overflow-hidden">
                <div className="overflow-x-auto">
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontFamily: 'Arial, sans-serif' }}>
                    <thead>
                      <tr>
                        <th style={{ backgroundColor: '#1e3a5f', color: 'white', padding: '10px 16px', textAlign: 'left', fontSize: '12px', fontWeight: 'bold' }}>PRODUCT</th>
                        <th style={{ backgroundColor: '#1e3a5f', color: 'white', padding: '10px 16px', textAlign: 'center', fontSize: '12px', fontWeight: 'bold', minWidth: '120px' }}>CODE</th>
                        <th style={{ backgroundColor: '#1e3a5f', color: 'white', padding: '10px 16px', textAlign: 'center', fontSize: '12px', fontWeight: 'bold', minWidth: '80px' }}>QTY</th>
                        <th style={{ backgroundColor: '#1e3a5f', color: 'white', padding: '10px 16px', textAlign: 'center', fontSize: '12px', fontWeight: 'bold', minWidth: '80px' }}>UNIT</th>
                      </tr>
                    </thead>
                    <tbody>
                      {schrippsOrderItems.map((item, idx) => (
                        <tr key={item.productId} style={{ backgroundColor: idx % 2 === 0 ? '#ffffff' : '#f7fafc' }}>
                          <td style={{ padding: '10px 16px', fontSize: '13px', color: '#1a202c', borderBottom: '1px solid #e2e8f0' }}>{item.name}</td>
                          <td style={{ textAlign: 'center', fontFamily: 'monospace', fontSize: '13px', fontWeight: 'bold', color: '#2563eb', borderBottom: '1px solid #e2e8f0', borderLeft: '1px solid #e2e8f0', padding: '10px' }}>{item.code || '—'}</td>
                          <td style={{ textAlign: 'center', fontWeight: 'bold', fontSize: '20px', color: '#1a202c', borderBottom: '1px solid #e2e8f0', borderLeft: '1px solid #e2e8f0', padding: '10px' }}>{item.qty}</td>
                          <td style={{ textAlign: 'center', fontSize: '12px', color: '#718096', borderBottom: '1px solid #e2e8f0', borderLeft: '1px solid #e2e8f0', padding: '10px' }}>pc</td>
                        </tr>
                      ))}
                      <tr style={{ backgroundColor: '#edf2f7', borderTop: '3px solid #1e3a5f' }}>
                        <td colSpan={2} style={{ padding: '10px 16px', fontWeight: 'bold', fontSize: '13px' }}>TOTAL</td>
                        <td style={{ textAlign: 'center', fontWeight: 'bold', fontSize: '20px', borderLeft: '1px solid #cbd5e0', padding: '10px' }}>
                          {schrippsOrderItems.reduce((s, i) => s + i.qty, 0)}
                        </td>
                        <td style={{ borderLeft: '1px solid #cbd5e0' }} />
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {effectiveOrders.length === 0 && (
          <div className="text-center py-16 text-bark-800/40">
            <p className="font-display text-lg">No orders for {productionRangeLabel}</p>
            <p className="text-sm mt-1">Orders will appear here once submitted</p>
          </div>
        )}
      </div>
    </AppShell>
  )
}

function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="card px-4 py-3">
      <div className="text-xs text-bark-800/60 font-mono mb-0.5">{label}</div>
      <div className="font-display text-2xl text-bark-900">{value}</div>
    </div>
  )
}
