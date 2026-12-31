'use client'
import { useEffect, useMemo, useRef, useState } from 'react'
import AppShell from '@/components/layout/AppShell'
import { useAuth } from '@/lib/auth-context'
import { useProducts } from '@/lib/useProducts'
import { customersService, ordersService } from '@/lib/db'
import { laborDb } from '@/lib/laborDb'
import {
  DEFAULT_STANDARDS, LaborDay, LaborDept, LaborStandards, Roster, ShapeClass, GustoParsed,
  computePack, computeMixBake, computeShape, deliveryDatesFor, deliveryDatesOf, efficiencyPct,
  efficiencyStatus, nameKey, parseGustoHours, parseCsv, splitHours, SHAPE_CLASS_LABELS, EffStatus,
  SHAPE_CLASSES, ExtraItem, ShapeMap, shapeClassOf,
  MixLogDay, mixLogHours, mixLogKg,
} from '@/lib/labor'
import { OVEN_GROUPS, OvenDay, OvenLoad, groupLabel, mixedTemperature, summarizeOvenDay } from '@/lib/oven'
import { DEFAULT_DISTRO, DayKpi, DaySnapshot, DistroSettings, computeDayKpi, dailyNumbers, sameSnapshot, statusesFor, Status } from '@/lib/kpi'
import type { Customer, Order, Product } from '@/types'
import { addDays, format, parseISO } from 'date-fns'
import toast from 'react-hot-toast'
import { Upload, Save } from 'lucide-react'

type LaborTab = 'forecast' | 'performance' | 'settings'

const STATUS_COLOR: Record<EffStatus, string> = {
  good: '#4a7c59',
  ok: '#c4943a',
  poor: '#c0392b',
  none: '#cbd5e0',
}

const KPI_COLOR: Record<Status, string> = STATUS_COLOR
const h1 = (n: number) => n.toFixed(1)
const h2 = (n: number) => n.toFixed(2)
const money = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}`

// ─── Small pieces ────────────────────────────────────────────────────────────
function StatCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="card p-4">
      <div className="text-xs uppercase tracking-wide text-bark-800/60">{label}</div>
      <div className="font-display text-3xl text-bark-900 mt-1">{value}</div>
      {sub && <div className="text-xs text-bark-800/60 mt-1">{sub}</div>}
    </div>
  )
}

function EffBar({
  label, expected, actual, standards, note,
}: {
  label: string
  expected: number | null
  actual: number | null
  standards: LaborStandards
  note?: string
}) {
  const pct = expected !== null && actual !== null ? efficiencyPct(expected, actual) : null
  const status = efficiencyStatus(pct, standards)
  const width = pct === null ? 0 : Math.min(pct, 150) / 150 * 100
  const over = expected !== null && actual !== null && actual > expected ? actual - expected : 0
  return (
    <div className="mb-5">
      <div className="flex items-baseline justify-between mb-1 gap-3">
        <div className="font-medium text-bark-900">{label}</div>
        <div className="text-sm text-bark-800/70 text-right">
          {expected !== null ? `Expected ${h1(expected)} h` : 'Expected —'}
          {' · '}
          {actual !== null ? `Actual ${h1(actual)} h` : 'Actual —'}
          {' · '}
          <span style={{ color: STATUS_COLOR[status], fontWeight: 700 }}>
            {pct === null ? '—' : `${pct.toFixed(0)}%`}
          </span>
        </div>
      </div>
      <div className="relative h-4 rounded bg-cream-100 overflow-hidden">
        <div style={{ width: `${width}%`, backgroundColor: STATUS_COLOR[status] }} className="h-full rounded" />
        {/* marker at 100% */}
        <div style={{ left: `${(100 / 150) * 100}%` }} className="absolute top-0 bottom-0 w-px bg-bark-900/50" />
      </div>
      <div className="text-xs mt-1" style={{ color: over > 0 ? STATUS_COLOR.poor : undefined }}>
        {over > 0 ? `Used ${h1(over)} h more than expected. ` : ''}
        <span className="text-bark-800/50">{note}</span>
      </div>
    </div>
  )
}

// One horizontal bar split into departments, scaled so Expected and Actual bars compare fairly.
const DEPT_COLORS: Record<string, string> = {
  Packing: '#c4943a', Shaping: '#7a8b55', Mixing: '#8b6355', Baking: '#b5532a', Other: '#cbd5e0',
}
type Segment = { label: string; hours: number | null }

function StackedBar({ title, segments, scale }: { title: string; segments: Segment[]; scale: number }) {
  const total = segments.reduce((s, x) => s + (x.hours || 0), 0)
  return (
    <div className="mb-3">
      <div className="flex items-baseline justify-between mb-1">
        <div className="text-sm font-medium text-bark-900">{title}</div>
        <div className="text-sm text-bark-800/70">{h1(total)} h</div>
      </div>
      <div className="flex h-6 rounded overflow-hidden bg-cream-100">
        {segments.map(seg => {
          const hrs = seg.hours || 0
          if (hrs <= 0) return null
          return (
            <div
              key={seg.label}
              title={`${seg.label}: ${h1(hrs)} h`}
              style={{ width: `${(hrs / scale) * 100}%`, backgroundColor: DEPT_COLORS[seg.label] || '#999' }}
              className="h-full flex items-center justify-center text-[10px] text-white overflow-hidden"
            >
              {hrs / scale > 0.07 ? h1(hrs) : ''}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function Legend() {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-bark-800/70 mt-1">
      {Object.entries(DEPT_COLORS).map(([k, c]) => (
        <span key={k} className="flex items-center gap-1"><span style={{ backgroundColor: c }} className="inline-block w-3 h-3 rounded-sm" />{k}</span>
      ))}
    </div>
  )
}

// ─── Page ────────────────────────────────────────────────────────────────────
export default function LaborPage() {
  const { appUser } = useAuth()
  const { products } = useProducts()

  const [tab, setTab] = useState<LaborTab>('forecast')
  const [date, setDate] = useState(format(new Date(), 'yyyy-MM-dd')) // production date
  const [customers, setCustomers] = useState<Customer[]>([])
  const [orders, setOrders] = useState<Order[]>([])
  const [ordersLoading, setOrdersLoading] = useState(true)
  const [standards, setStandards] = useState<LaborStandards>(DEFAULT_STANDARDS)
  const [distro, setDistro] = useState<DistroSettings>(DEFAULT_DISTRO)   // distributor charges, for the day's actual distribution
  const [roster, setRoster] = useState<Roster>({})
  const [shapeMap, setShapeMap] = useState<ShapeMap>({})
  const [day, setDay] = useState<LaborDay | null>(null)
  const [mixLog, setMixLog] = useState<MixLogDay | null>(null)
  const [ordersFor, setOrdersFor] = useState('')   // production date the loaded orders belong to
  const [mixFor, setMixFor] = useState('')         // production date the mix log state belongs to
  const [cfgReady, setCfgReady] = useState(false)  // standards, roster and product types are loaded
  const [ovenDay, setOvenDay] = useState<OvenDay | null>(null)  // the crew's oven log for the day
  const [ovenFor, setOvenFor] = useState('')                    // production date the oven log belongs to
  const [ovenError, setOvenError] = useState('')

  const isAdmin = appUser?.role === 'admin'
  const ownDates = day && day.date === date && Array.isArray(day.deliveryDates) ? day.deliveryDates.join(',') : ''
  const deliveryDates = useMemo(() => deliveryDatesOf(date, ownDates ? { deliveryDates: ownDates.split(',') } : null), [date, ownDates])

  useEffect(() => {
    if (!isAdmin) return
    const unsub = customersService.subscribeAll(setCustomers)
    Promise.all([
      laborDb.getStandards().then(setStandards),
      laborDb.getDistro().then(setDistro),
      laborDb.getRoster().then(setRoster),
      laborDb.getShapeMap().then(setShapeMap),
    ]).then(() => setCfgReady(true)).catch(() => toast.error('Could not load labor settings'))
    return () => unsub()
  }, [isAdmin])

  useEffect(() => {
    if (!isAdmin) return
    let cancelled = false
    setOrdersLoading(true)
    Promise.all(deliveryDates.map(d => ordersService.getByDate(d)))
      .then(lists => { if (!cancelled) { setOrders(lists.flat()); setOrdersFor(date) } })
      .catch(() => toast.error('Could not load orders'))
      .finally(() => { if (!cancelled) setOrdersLoading(false) })
    return () => { cancelled = true }
  }, [isAdmin, deliveryDates])

  useEffect(() => {
    if (!isAdmin) return
    return laborDb.subscribeDay(date, setDay)
  }, [isAdmin, date])

  useEffect(() => {
    if (!isAdmin) return
    return laborDb.subscribeMixLog(date, l => { setMixLog(l); setMixFor(date) })
  }, [isAdmin, date])

  // Oven loads come from the crew's own Google Sheet (published as CSV); the server reads it for us.
  useEffect(() => {
    if (!isAdmin || !cfgReady) return
    let cancelled = false
    const urls = standards.ovenCsvUrls || []
    if (!urls.length) { setOvenDay(null); setOvenError(''); setOvenFor(date); return }
    fetch('/api/oven-loads?date=' + date + urls.map(u => '&u=' + encodeURIComponent(u)).join(''))
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('status ' + r.status))))
      .then((j: { loads: OvenLoad[]; errors?: string[] }) => {
        if (cancelled) return
        setOvenDay(summarizeOvenDay(j.loads || []))
        setOvenError((j.errors || []).join(' '))
        setOvenFor(date)
      })
      .catch(() => {
        if (cancelled) return
        setOvenDay(null); setOvenError('Could not read the oven log sheet. Check the links in Settings.'); setOvenFor(date)
      })
    return () => { cancelled = true }
  }, [isAdmin, cfgReady, date, standards.ovenCsvUrls])

  const extraItems = day?.extra || []   // typed by hand; David's pieces are added automatically on top
  const dk: DayKpi = useMemo(
    () => computeDayKpi({ orders, customers, products, standards, shapeMap, roster, day, mixLog, ovenDay: ovenFor === date ? ovenDay : null }),
    [orders, customers, products, standards, shapeMap, roster, day, mixLog, ovenDay, ovenFor, date],
  )
  const { pack, shape, rev, mixBake } = dk

  // Keep a saved summary of the day's numbers for the KPI Dashboard. Only saved when everything it depends on
  // belongs to the selected day, and only when the numbers actually changed.
  const snapKey = useRef('')
  useEffect(() => {
    const ready = isAdmin && cfgReady && !ordersLoading && ordersFor === date && mixFor === date && ovenFor === date && customers.length > 0
    if (!ready || !day || day.date !== date || !day.uploadedAt || !dk.snapshot) return
    if (sameSnapshot(day.kpi, dk.snapshot)) return
    const key = date + JSON.stringify({ ...dk.snapshot, savedAt: undefined })
    if (snapKey.current === key) return
    snapKey.current = key
    laborDb.saveKpi(date, dk.snapshot).catch(() => { snapKey.current = '' })
  }, [isAdmin, cfgReady, ordersLoading, ordersFor, mixFor, ovenFor, date, customers.length, day, dk.snapshot])

  if (!appUser) {
    return <AppShell><div className="p-6 text-bark-800/60">Checking access…</div></AppShell>
  }
  if (!isAdmin) {
    return (
      <AppShell>
        <div className="card p-8 max-w-lg">
          <h1 className="section-header">Labor</h1>
          <p className="text-bark-800/70 mt-2">This page is available to admins only.</p>
        </div>
      </AppShell>
    )
  }

  const tabs: { id: LaborTab; label: string }[] = [
    { id: 'forecast', label: 'Forecast' },
    { id: 'performance', label: 'Daily Performance' },
    { id: 'settings', label: 'Standards & Roster' },
  ]

  const deliveryLabel = deliveryDates.map(d => format(parseISO(d), 'EEE MMM d')).join(' + ') + (ownDates ? ' (set by you)' : '')

  return (
    <AppShell>
      <div className="max-w-5xl">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between mb-4">
          <div>
            <h1 className="section-header">Operations KPIs / Labor</h1>
            <p className="text-bark-800/60 text-sm">
              Production day {format(parseISO(date), 'EEE MMM d')} · covers deliveries {deliveryLabel}
            </p>
          </div>
          <input type="date" value={date} onChange={e => e.target.value && setDate(e.target.value)} className="input w-44" />
        </div>

        <div className="flex gap-0 mb-6 border-b border-wheat-400/30 overflow-x-auto">
          {tabs.map(t => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              style={{
                padding: '12px 16px', whiteSpace: 'nowrap', flexShrink: 0, fontSize: '14px', fontWeight: 500,
                borderBottom: tab === t.id ? '2px solid #c4943a' : '2px solid transparent',
                color: tab === t.id ? '#1a0f00' : '#7a6040', background: 'none', cursor: 'pointer', marginBottom: '-1px',
              }}
            >
              {t.label}
            </button>
          ))}
        </div>

        {!ordersLoading && ordersFor === date && dk.split.zeroPriced.length > 0 && (
          <div className="card p-4 mb-5 border text-sm" style={{ borderColor: '#c0392b' }}>
            <div className="font-medium" style={{ color: '#c0392b' }}>
              {dk.split.zeroPriced.length} order line{dk.split.zeroPriced.length === 1 ? ' has' : 's have'} no price, so revenue is too low
            </div>
            <ul className="mt-1 text-bark-800/80 list-disc ml-5">
              {dk.split.zeroPriced.slice(0, 8).map(z => <li key={z.customer + z.product}>{z.customer}: {z.product}</li>)}
              {dk.split.zeroPriced.length > 8 && <li>and {dk.split.zeroPriced.length - 8} more</li>}
            </ul>
            <div className="text-xs text-bark-800/60 mt-1">
              Set the price on the customer record, then fix the order. Orders for customers with "sample" in the name are ignored.
            </div>
          </div>
        )}

        {tab === 'forecast' && (
          <ForecastTab
            loading={ordersLoading} pack={pack} shape={shape} mixBake={mixBake} revenue={rev.revenue + dk.extraRevenue} invoices={dk.invoices}
            standards={standards} date={date} extra={extraItems} ovenDay={ovenFor === date ? ovenDay : null} ovenError={ovenError}
          />
        )}
        {tab === 'performance' && (
          <PerformanceTab
            date={date} setDate={setDate} loading={ordersLoading}
            pack={pack} shape={shape} mixBake={mixBake} mixLog={mixLog} revenue={rev.revenue + dk.extraRevenue} invoices={dk.invoices}
            standards={standards} distro={distro} roster={roster} setRoster={setRoster} day={day} snapshot={dk.snapshot}
            autoExtras={dk.autoExtras} extraRevenue={dk.extraRevenue} market={dk.farmersMarket} ovenDay={ovenFor === date ? ovenDay : null}
          />
        )}
        {tab === 'settings' && (
          <SettingsTab
            standards={standards} setStandards={setStandards} roster={roster} setRoster={setRoster}
            products={products} shapeMap={shapeMap} setShapeMap={setShapeMap} customers={customers}
          />
        )}
      </div>
    </AppShell>
  )
}

// ─── FORECAST ────────────────────────────────────────────────────────────────
function ForecastTab({
  loading, pack, shape, mixBake, revenue, invoices, standards, date, extra, ovenDay, ovenError,
}: {
  ovenDay: OvenDay | null
  ovenError: string
  loading: boolean
  pack: ReturnType<typeof computePack>
  shape: ReturnType<typeof computeShape>
  mixBake: ReturnType<typeof computeMixBake>
  revenue: number
  invoices: number
  standards: LaborStandards
  date: string
  extra: ExtraItem[]
}) {
  const bakeHours = mixBake.rackHours + mixBake.deckHours
  const modeled = pack.expectedHours + shape.workcellHours + mixBake.mixHours + bakeHours
  const segments: Segment[] = [
    { label: 'Packing', hours: pack.expectedHours }, { label: 'Shaping', hours: shape.workcellHours },
    { label: 'Mixing', hours: mixBake.mixHours }, { label: 'Baking', hours: bakeHours },
  ]
  const people = (h: number) => `≈ ${(h / standards.shiftHours).toFixed(1)} people on a ${standards.shiftHours} h shift`
  return (
    <div>
      <div className="mb-4 p-3 rounded-lg bg-wheat-100 border border-wheat-300 text-sm text-bark-800/70">
        <b>FORECAST</b> — calculated from orders already in the OMS, using your labor standards. These are expected
        hours, not actual results. Baking hours are oven running time (one rack oven, one deck oven). Pretzels and
        Schripps products are made by another team and are left out.
      </div>
      {loading && <div className="text-bark-800/60 mb-3">Loading orders…</div>}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
        <StatCard label="Expected packing hours" value={h1(pack.expectedHours)} sub={people(pack.expectedHours)} />
        <StatCard label="Expected shaping hours" value={h1(shape.workcellHours)} sub={people(shape.workcellHours)} />
        <StatCard label="Expected mixing hours" value={h1(mixBake.mixHours)} sub={`${Math.round(mixBake.mixKg)} kg dough`} />
        <StatCard label="Expected baking hours" value={h1(bakeHours)}
          sub={`rack ${h1(mixBake.rackHours)} · deck ${h1(mixBake.deckHours)} (oven time)`} />
      </div>
      <div className="grid grid-cols-2 gap-3 mb-6">
        <StatCard label="Expected labor hours, all departments" value={h1(modeled)} sub="packing + shaping + mixing + baking" />
        <StatCard label="Expected revenue" value={money(revenue)} sub={`${invoices} invoices`} />
      </div>

      <div className="card p-5 mb-6">
        <div className="font-display text-lg text-bark-900 mb-3">Full production day (expected hours)</div>
        <StackedBar title="Expected" segments={segments} scale={Math.max(modeled, 1)} />
        <Legend />
      </div>

      <div className="card overflow-hidden mb-6">
        <div className="px-4 py-3 font-display text-lg text-bark-900">Packing</div>
        <table className="table-base">
          <thead>
            <tr><th>Item</th><th style={{ textAlign: 'right' }}>Count</th><th style={{ textAlign: 'right' }}>Minutes</th></tr>
          </thead>
          <tbody>
            <tr><td>Invoices</td><td style={{ textAlign: 'right' }}>{pack.invoices}</td><td style={{ textAlign: 'right' }}>{h1(pack.invoiceMinutes)}</td></tr>
            <tr><td>FreshDirect invoices (extra)</td><td style={{ textAlign: 'right' }}>{pack.freshDirectInvoices}</td><td style={{ textAlign: 'right' }}>{h1(pack.freshDirectMinutes)}</td></tr>
            <tr><td>Thick-sliced units</td><td style={{ textAlign: 'right' }}>{pack.thickUnits}</td><td style={{ textAlign: 'right' }}>{h1(pack.thickMinutes)}</td></tr>
            <tr><td>Regular-sliced units</td><td style={{ textAlign: 'right' }}>{pack.regularUnits}</td><td style={{ textAlign: 'right' }}>{h1(pack.regularMinutes)}</td></tr>
            <tr><td>Bun-sliced units</td><td style={{ textAlign: 'right' }}>{pack.bunUnits}</td><td style={{ textAlign: 'right' }}>{h1(pack.bunMinutes)}</td></tr>
            <tr style={{ fontWeight: 700 }}>
              <td>Total</td><td style={{ textAlign: 'right' }}>{h1(pack.expectedHours)} h</td>
              <td style={{ textAlign: 'right' }}>{h1(pack.expectedMinutes)}</td>
            </tr>
          </tbody>
        </table>
        <div className="px-4 py-2 text-xs text-bark-800/60">
          Slice-dominance index: {(pack.sdi * 100).toFixed(0)}% of packing time is slicing.
          Customers on your exclusion list are left out.
        </div>
      </div>

      <div className="card overflow-hidden mb-6">
        <div className="px-4 py-3 font-display text-lg text-bark-900">Shaping</div>
        <table className="table-base">
          <thead>
            <tr>
              <th>Product type</th><th style={{ textAlign: 'right' }}>Units</th>
              <th style={{ textAlign: 'right' }}>Hours / unit</th><th style={{ textAlign: 'right' }}>Touch hours</th>
            </tr>
          </thead>
          <tbody>
            {shape.rows.filter(r => r.units > 0).map(r => (
              <tr key={r.cls}>
                <td>{r.label}</td>
                <td style={{ textAlign: 'right' }}>{r.units}</td>
                <td style={{ textAlign: 'right' }}>{r.coefficient}</td>
                <td style={{ textAlign: 'right' }}>{h2(r.hours)}</td>
              </tr>
            ))}
            {shape.extraRows.map(r => (
              <tr key={r.id}>
                <td>{r.project || 'Extra production'} <span className="text-bark-800/50">(no invoice · {r.label})</span></td>
                <td style={{ textAlign: 'right' }}>{r.units}</td>
                <td style={{ textAlign: 'right' }}>{+(r.hours / r.units).toFixed(4)}</td>
                <td style={{ textAlign: 'right' }}>{h2(r.hours)}</td>
              </tr>
            ))}
            <tr style={{ fontWeight: 700 }}>
              <td>Touch hours</td><td style={{ textAlign: 'right' }}>{shape.totalUnits}</td><td />
              <td style={{ textAlign: 'right' }}>{h2(shape.touchHours)}</td>
            </tr>
            <tr style={{ fontWeight: 700 }}>
              <td>Workcell hours (× {standards.workcellFactor})</td><td /><td />
              <td style={{ textAlign: 'right' }}>{h2(shape.workcellHours)}</td>
            </tr>
          </tbody>
        </table>
        {shape.otherProducts.length > 0 && (
          <div className="px-4 py-2 text-xs text-bark-800/60">
            Counted as "Other (not defined)": {shape.otherProducts.join(', ')}. You can set their type on the Standards & Roster tab.
          </div>
        )}
      </div>

      <div className="card overflow-hidden mb-6">
        <div className="px-4 py-3 font-display text-lg text-bark-900">Mixing</div>
        <table className="table-base">
          <thead><tr><th>Item</th><th style={{ textAlign: 'right' }}>Value</th></tr></thead>
          <tbody>
            <tr><td>Planned dough (unit weight × quantity)</td><td style={{ textAlign: 'right' }}>{Math.round(mixBake.mixKg).toLocaleString()} kg</td></tr>
            <tr><td>Standard</td><td style={{ textAlign: 'right' }}>{standards.mixKgPerHour} kg per mix hour</td></tr>
            <tr style={{ fontWeight: 700 }}><td>Expected mix hours</td><td style={{ textAlign: 'right' }}>{h2(mixBake.mixHours)} h</td></tr>
          </tbody>
        </table>
        {mixBake.missingWeights.length > 0 && (
          <div className="px-4 py-2 text-xs text-bark-800/60">
            No unit weight set, so not in the kg total: {mixBake.missingWeights.join(', ')}.
          </div>
        )}
      </div>

      <div className="card overflow-hidden mb-6">
        <div className="px-4 py-3 font-display text-lg text-bark-900">Baking</div>
        <table className="table-base">
          <thead>
            <tr>
              <th>Rack oven group</th><th style={{ textAlign: 'right' }}>Units</th><th style={{ textAlign: 'right' }}>Racks</th>
              <th style={{ textAlign: 'right' }}>Bake</th><th style={{ textAlign: 'right' }}>Planned oven min</th>
              {ovenDay && <th style={{ textAlign: 'right' }}>Logged oven min</th>}
            </tr>
          </thead>
          <tbody>
            {mixBake.ovenPlan.rows.map(r => (
              <tr key={r.id}>
                <td>{r.label}</td>
                <td style={{ textAlign: 'right' }}>{Math.round(r.units).toLocaleString()}</td>
                <td style={{ textAlign: 'right' }}>{r.racks} <span className="text-bark-800/50">({r.rackFraction.toFixed(1)})</span></td>
                <td style={{ textAlign: 'right' }}>{r.tempF}°F · {r.minutes} + {standards.ovenTurnaroundMin} min</td>
                <td style={{ textAlign: 'right' }}>{Math.round(r.ovenMinutes)}</td>
                {ovenDay && <td style={{ textAlign: 'right' }}>{Math.round(ovenDay.byGroup[r.id]?.minutes || 0)}</td>}
              </tr>
            ))}
            {ovenDay && Object.entries(ovenDay.byGroup)
              .filter(([id]) => !mixBake.ovenPlan.rows.some(r => r.id === id))
              .map(([id, g]) => (
                <tr key={id} className="text-bark-800/60">
                  <td>{groupLabel(id)} <span className="text-xs">(logged, not on today's orders)</span></td>
                  <td style={{ textAlign: 'right' }}>{Math.round(g.units).toLocaleString()}</td><td /><td /><td />
                  <td style={{ textAlign: 'right' }}>{Math.round(g.minutes)}</td>
                </tr>
              ))}
            {(() => {
              // Sourdough Pullmans are logged under "Pullman (Grande)", so compare the large Pullmans together.
              const pl = mixBake.ovenPlan.rows.filter(r => r.id.startsWith('pullman_l_'))
              if (!ovenDay || !pl.some(r => r.id === 'pullman_l_440') || pl.length < 2) return null
              const planned = pl.reduce((t, r) => t + r.ovenMinutes, 0)
              const logged = Object.entries(ovenDay.byGroup).filter(([id]) => id.startsWith('pullman_l_')).reduce((t, [, g]) => t + g.minutes, 0)
              return (
                <tr className="text-bark-800/60">
                  <td>All large Pullmans together <span className="text-xs">(sourdough Pullmans are logged under Pullman Grande)</span></td>
                  <td /><td /><td /><td style={{ textAlign: 'right' }}>{Math.round(planned)}</td><td style={{ textAlign: 'right' }}>{Math.round(logged)}</td>
                </tr>
              )
            })()}
            <tr style={{ fontWeight: 700 }}>
              <td>Rack oven total</td>
              <td style={{ textAlign: 'right' }}>{Math.round(mixBake.rackUnits).toLocaleString()}</td>
              <td style={{ textAlign: 'right' }}>{mixBake.rackEquivalents}</td><td />
              <td style={{ textAlign: 'right' }}>{Math.round(mixBake.rackHours * 60)} ({h2(mixBake.rackHours)} h)</td>
              {ovenDay && <td style={{ textAlign: 'right' }}>{Math.round(ovenDay.rackMinutes)} ({h2(ovenDay.rackMinutes / 60)} h)</td>}
            </tr>
            <tr>
              <td>Deck oven (Bake Sheet items)</td>
              <td style={{ textAlign: 'right' }}>{Math.round(mixBake.deckUnits).toLocaleString()} loaves</td><td />
              <td style={{ textAlign: 'right' }}>{standards.deckUnitsPerHour} / h</td>
              <td style={{ textAlign: 'right' }}>{Math.round(mixBake.deckHours * 60)} ({h2(mixBake.deckHours)} h)</td>
              {ovenDay && <td style={{ textAlign: 'right' }}>{Math.round(ovenDay.deckMinutes)}</td>}
            </tr>
            {mixBake.handlingHours > 0 && (
              <tr>
                <td>Handling: egg wash {mixBake.ovenPlan.handling.eggWashRacks} racks · seeds {mixBake.ovenPlan.handling.seedRacks} · depan {mixBake.ovenPlan.handling.depanRacks}</td>
                <td /><td /><td /><td style={{ textAlign: 'right' }}>{Math.round(mixBake.ovenPlan.handling.minutes)}</td>{ovenDay && <td />}
              </tr>
            )}
            <tr style={{ fontWeight: 700 }}>
              <td>Expected oven hours (rack + deck)</td><td /><td /><td /><td style={{ textAlign: 'right' }}>{h2(bakeHours)}</td>{ovenDay && <td />}
            </tr>
          </tbody>
        </table>
        <div className="px-4 py-2 text-xs text-bark-800/60">
          Racks are rounded up within each group, because items with a different bake time or temperature cannot share a rack. At 360°F, milk, brioche and multigrain are also baked on separate racks.
          Oven minutes = racks × (bake time + {standards.ovenTurnaroundMin} min load and unload). Rack oven minutes are machine time, so they do not depend on how many ovens run.
          {mixBake.handlingHours > 0 && <> Handling time ({h2(mixBake.handlingHours)} h) is shown for labor and is not part of oven hours.</>}
          {mixBake.unclassified.length > 0 && <> No rack size defined, so left out: {mixBake.unclassified.join(', ')}.</>}
          {mixBake.outsideUnits > 0 && <> {Math.round(mixBake.outsideUnits)} pretzel / Schripps units left out (other team).</>}
          {ovenError && <span className="text-red-700"> {ovenError}</span>}
        </div>
        {ovenDay && ovenDay.review.length > 0 && (
          <div className="px-4 pb-3">
            <div className="text-sm font-semibold text-bark-900 mb-1">Oven log entries to check ({ovenDay.review.length})</div>
            <ul className="text-xs text-bark-800/80 list-disc pl-5">
              {ovenDay.review.slice(0, 12).map((l, i) => (
                <li key={i}>{l.start} {l.product}: {l.raw || 'no units'} — {l.review}</li>
              ))}
            </ul>
          </div>
        )}
        {ovenDay && ovenDay.rackLoads.some(mixedTemperature) && (
          <div className="px-4 pb-3 text-xs text-red-700">
            A combined load mixes 360°F and 440°F items: {ovenDay.rackLoads.filter(mixedTemperature).map(l => `${l.start} ${l.product} (${l.raw})`).join('; ')}.
          </div>
        )}
      </div>

    </div>
  )
}

// ─── DAILY PERFORMANCE ───────────────────────────────────────────────────────
function PerformanceTab({
  date, setDate, loading, pack, shape, mixBake, mixLog, revenue, invoices, standards, distro, roster, setRoster, day, snapshot, autoExtras, extraRevenue, market, ovenDay,
}: {
  ovenDay: OvenDay | null
  date: string
  setDate: (d: string) => void
  loading: boolean
  pack: ReturnType<typeof computePack>
  shape: ReturnType<typeof computeShape>
  mixBake: ReturnType<typeof computeMixBake>
  mixLog: MixLogDay | null
  revenue: number
  invoices: number
  standards: LaborStandards
  distro: DistroSettings
  roster: Roster
  setRoster: (r: Roster) => void
  day: LaborDay | null
  snapshot: DaySnapshot | null
  autoExtras: ExtraItem[]
  extraRevenue: number
  market: { on: boolean; auto: boolean }
}) {
  const fileRef = useRef<HTMLInputElement>(null)
  const [pending, setPending] = useState<GustoParsed | null>(null)
  const [choices, setChoices] = useState<Record<string, LaborDept | ''>>({})
  const [workcell, setWorkcell] = useState('')
  const [rackHrs, setRackHrs] = useState('')
  const [deckHrs, setDeckHrs] = useState('')
  const [revOverride, setRevOverride] = useState('')
  const [deliveryPick, setDeliveryPick] = useState('')   // one delivery date this day's revenue comes from; blank = the usual
  const [neighborDays, setNeighborDays] = useState<(LaborDay | null)[]>([])
  const [fmChoice, setFmChoice] = useState<'auto' | 'yes' | 'no'>('auto')
  const [notes, setNotes] = useState({ general: '', packaging: '', production: '' })

  // Nearby days, only to warn when two production days would count the same deliveries.
  useEffect(() => {
    let cancelled = false
    const near = [-3, -2, -1, 1, 2, 3].map(n => format(addDays(parseISO(date), n), 'yyyy-MM-dd'))
    laborDb.getDays(near).then(r => { if (!cancelled) setNeighborDays(r) }).catch(() => { if (!cancelled) setNeighborDays([]) })
    return () => { cancelled = true }
  }, [date])
  const usualDates = deliveryDatesFor(date)
  const pickedDates = /^\d{4}-\d{2}-\d{2}$/.test(deliveryPick) ? [deliveryPick] : usualDates
  const clash = neighborDays.find(n => n && n.date !== date && n.uploadedAt && deliveryDatesOf(n.date, n).some(d => pickedDates.includes(d)))
  const deliveryOverlap = clash
    ? `Heads up: ${format(parseISO(clash.date), 'EEE MMM d')} also counts ${deliveryDatesOf(clash.date, clash).filter(d => pickedDates.includes(d)).map(d => format(parseISO(d), 'EEE MMM d')).join(' + ')}, so that revenue would be counted twice.`
    : ''

  // Load the saved day's values into the form when the date/day changes.
  useEffect(() => {
    setWorkcell(day?.actualWorkcellHours ? String(day.actualWorkcellHours) : '')
    setRackHrs(day?.actualRackHours ? String(day.actualRackHours) : '')
    setDeckHrs(day?.actualDeckHours ? String(day.actualDeckHours) : '')
    setRevOverride(day?.revenueOverride ? String(day.revenueOverride) : '')
    setDeliveryPick(day?.deliveryDates && day.deliveryDates.length ? day.deliveryDates[0] : '')
    setFmChoice(day?.farmersMarket === true ? 'yes' : day?.farmersMarket === false ? 'no' : 'auto')
    setNotes({
      general: day?.notes?.general || '',
      packaging: day?.notes?.packaging || '',
      production: day?.notes?.production || '',
    })
  }, [day?.date, day?.uploadedAt, day?.actualWorkcellHours, day?.actualRackHours, day?.actualDeckHours, day?.revenueOverride, day?.farmersMarket, day?.deliveryDates?.join(',')])

  const [splitIndex, setSplitIndex] = useState<number | null>(null)
  const [splitValue, setSplitValue] = useState('')

  const hasHours = !!day?.uploadedAt
  const totalHours = hasHours ? (day?.totalHours ?? 0) : null
  const packHours = hasHours ? (day?.packHours ?? 0) : null
  const prodHours = hasHours ? (day?.productionHours ?? 0) : null
  const wcActual = parseFloat(workcell) > 0 ? parseFloat(workcell) : null
  const revenueUsed = parseFloat(revOverride) > 0 ? parseFloat(revOverride) : revenue

  // Mixing: hours and kilos come from the Mix Log on the Production page.
  const mixHoursActual = mixLog && mixLogHours(mixLog) > 0 ? mixLogHours(mixLog) : null
  const kgLogged = mixLogKg(mixLog)
  const mixKgUsed = kgLogged > 0 ? kgLogged : mixBake.mixKg
  const mixExpected = standards.mixKgPerHour > 0 ? mixKgUsed / standards.mixKgPerHour : 0
  // Baking: oven running time typed from the oven logs.
  const rackLogged = ovenDay && ovenDay.rackMinutes > 0 ? ovenDay.rackMinutes / 60 : null   // from the crew's oven log sheet
  const rackActual = parseFloat(rackHrs) > 0 ? parseFloat(rackHrs) : rackLogged
  const deckActual = parseFloat(deckHrs) > 0 ? parseFloat(deckHrs) : null
  const bakeActual = rackActual !== null || deckActual !== null ? (rackActual ?? 0) + (deckActual ?? 0) : null
  const bakeExpected = mixBake.rackHours + mixBake.deckHours

  // Overall efficiency covers every department that has actual hours entered.
  const scope: { label: string; expected: number; actual: number | null }[] = [
    { label: 'packing', expected: pack.expectedHours, actual: packHours },
    { label: 'shaping', expected: shape.workcellHours, actual: wcActual },
    { label: 'mixing', expected: mixExpected, actual: mixHoursActual },
    { label: 'baking', expected: bakeExpected, actual: bakeActual },
  ]
  const counted = scope.filter(x => x.actual !== null)
  const scopeExpected = counted.reduce((s, x) => s + x.expected, 0)
  const scopeActual = counted.length ? counted.reduce((s, x) => s + (x.actual as number), 0) : null
  const overallPct = scopeActual !== null ? efficiencyPct(scopeExpected, scopeActual) : null
  const overallStatus = efficiencyStatus(overallPct, standards)
  const missingDepts = scope.filter(x => x.actual === null).map(x => x.label)

  const knownActual = (packHours ?? 0) + (wcActual ?? 0) + (mixHoursActual ?? 0) + (bakeActual ?? 0)
  const otherActual = totalHours !== null ? Math.max(totalHours - knownActual, 0) : null
  const overCounted = totalHours !== null && knownActual > totalHours + 0.01
  const expSegments: Segment[] = [
    { label: 'Packing', hours: pack.expectedHours }, { label: 'Shaping', hours: shape.workcellHours },
    { label: 'Mixing', hours: mixExpected }, { label: 'Baking', hours: bakeExpected },
  ]
  const actSegments: Segment[] = [
    { label: 'Packing', hours: packHours }, { label: 'Shaping', hours: wcActual },
    { label: 'Mixing', hours: mixHoursActual }, { label: 'Baking', hours: bakeActual },
    { label: 'Other', hours: otherActual },
  ]
  const barScale = Math.max(
    expSegments.reduce((s, x) => s + (x.hours || 0), 0),
    actSegments.reduce((s, x) => s + (x.hours || 0), 0), 1,
  )

  async function applyUpload(parsed: GustoParsed, currentRoster: Roster) {
    const split = splitHours(parsed.people, currentRoster)
    await laborDb.saveDay({
      date: parsed.date,
      uploadedAt: new Date().toISOString(),
      people: split.rows,
      totalHours: split.totalHours,
      packHours: split.packHours,
      productionHours: split.productionHours,
      overtimeHours: split.overtimeHours,
      overtime: split.overtime,
    })
    if (parsed.date !== date) setDate(parsed.date)
    toast.success(`Hours saved for ${format(parseISO(parsed.date), 'EEE MMM d')}`)
  }

  // Save a new list of people for THIS day, and re-add the day's totals.
  async function saveDayPeople(people: { name: string; hours: number; dept: LaborDept }[], message: string) {
    if (!day) return
    const packHours = people.filter(p => p.dept === 'packaging').reduce((a, p) => a + p.hours, 0)
    const productionHours = people.filter(p => p.dept === 'production').reduce((a, p) => a + p.hours, 0)
    try {
      await laborDb.saveDay({ date: day.date, people, packHours, productionHours, totalHours: packHours + productionHours })
      toast.success(message)
    } catch {
      toast.error('Could not save')
    }
  }

  // Change one row's department for THIS day only.
  async function changeDayDept(index: number, dept: LaborDept) {
    if (!day?.people) return
    const name = day.people[index]?.name
    await saveDayPeople(day.people.map((p, i) => (i === index ? { ...p, dept } : p)), `${name} counted as ${dept === 'ignore' ? 'left out' : dept} for this day`)
  }

  // Split one row in two for THIS day: `otherHours` go to the other department (packaging <-> production), the rest stay.
  async function splitDayRow(index: number, otherHours: number) {
    if (!day?.people) return
    const row = day.people[index]
    if (!row || (row.dept !== 'packaging' && row.dept !== 'production')) return
    if (!(otherHours > 0) || otherHours >= row.hours) { toast.error(`Enter more than 0 and less than ${h2(row.hours)} hours`); return }
    const other: LaborDept = row.dept === 'production' ? 'packaging' : 'production'
    const moved = Math.round(otherHours * 100) / 100
    const kept = Math.round((row.hours - moved) * 100) / 100
    const people = [...day.people.slice(0, index), { ...row, hours: kept }, { name: row.name, hours: moved, dept: other }, ...day.people.slice(index + 1)]
    setSplitIndex(null)
    setSplitValue('')
    await saveDayPeople(people, `${row.name}: ${h2(kept)} h ${row.dept}, ${h2(moved)} h ${other}`)
  }

  // Put a split person back into one row (the hours of both rows added together, counted in the first row's department).
  async function joinDayRows(index: number) {
    if (!day?.people) return
    const row = day.people[index]
    if (!row) return
    const first = day.people.findIndex(p => p.name === row.name)
    if (first < 0 || first === index) return
    const people = day.people
      .map((p, i) => (i === first ? { ...p, hours: Math.round((p.hours + row.hours) * 100) / 100 } : p))
      .filter((_, i) => i !== index)
    await saveDayPeople(people, `${row.name} joined back into one row`)
  }

  async function handleFile(file: File) {
    try {
      let rows: any[][] = []
      if (/\.csv$/i.test(file.name)) {
        // Gusto's CSV export has the same layout as the Excel one.
        rows = parseCsv(await file.text())
      } else {
        const ExcelJS = (await import('exceljs')).default
        const wb = new ExcelJS.Workbook()
        await wb.xlsx.load(await file.arrayBuffer())
        const ws = wb.worksheets[0]
        ws.eachRow({ includeEmpty: true }, row => { rows.push((row.values as any[]).slice(1)) })
      }
      const parsed = parseGustoHours(rows)
      const split = splitHours(parsed.people, roster)
      if (split.unknown.length) {
        const init: Record<string, LaborDept | ''> = {}
        split.unknown.forEach(p => { init[nameKey(p.name)] = '' })
        setChoices(init)
        setPending(parsed)
        return
      }
      await applyUpload(parsed, roster)
    } catch (e: any) {
      toast.error(e?.message || 'Could not read that file')
    } finally {
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  async function saveAssignments() {
    if (!pending) return
    const next: Roster = { ...roster }
    pending.people.forEach(p => {
      const k = nameKey(p.name)
      const c = choices[k]
      if (c && !next[k]) next[k] = { name: p.name, dept: c }
    })
    try {
      await laborDb.saveRoster(next)
      setRoster(next)
      await applyUpload(pending, next)
      setPending(null)
    } catch {
      toast.error('Could not save')
    }
  }

  async function saveDetails() {
    try {
      await laborDb.saveDay({
        date,
        actualWorkcellHours: wcActual,
        actualRackHours: rackActual,
        actualDeckHours: deckActual,
        revenueOverride: parseFloat(revOverride) > 0 ? parseFloat(revOverride) : null,
        deliveryDates: /^\d{4}-\d{2}-\d{2}$/.test(deliveryPick) ? [deliveryPick] : null,
        farmersMarket: fmChoice === 'auto' ? null : fmChoice === 'yes',
        notes,
      })
      toast.success('Saved')
    } catch {
      toast.error('Could not save')
    }
  }

  // Net contribution and CPLH use the saved hours/pay and whatever revenue is shown (including a typed override).
  const live = snapshot ? { ...snapshot, revenue: revenueUsed } : null
  const dn = live ? dailyNumbers(live, distro) : null
  const st = dn ? statusesFor({ cplh: dn.cplh, prodCplh: dn.prodCplh, laborPct: dn.laborPct, netPct: dn.netPct }, standards) : null

  const unknownList = pending ? splitHours(pending.people, roster).unknown : []

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <input
          ref={fileRef} type="file" accept=".xlsx,.csv" className="hidden"
          onChange={e => { const f = e.target.files?.[0]; if (f) handleFile(f) }}
        />
        <button className="btn-primary flex items-center gap-2" onClick={() => fileRef.current?.click()}>
          <Upload className="w-4 h-4" /> Upload Gusto hours file
        </button>
        <span className="text-xs text-bark-800/60">
          {hasHours ? `Hours loaded ${format(parseISO(day!.uploadedAt!), 'MMM d, h:mm a')}` : 'No hours uploaded for this day yet'}
        </span>
      </div>

      {pending && (
        <div className="card p-4 mb-5 border border-wheat-400">
          <div className="font-medium text-bark-900 mb-1">New names in this file</div>
          <p className="text-sm text-bark-800/70 mb-3">
            Tell me where each person belongs once. After that, uploads are automatic.
          </p>
          {unknownList.map(p => {
            const k = nameKey(p.name)
            return (
              <div key={k} className="flex items-center justify-between gap-3 py-1">
                <div className="text-sm">{p.name} <span className="text-bark-800/50">· {h1(p.totalHours)} h</span></div>
                <select
                  className="input w-44" value={choices[k] || ''}
                  onChange={e => setChoices(prev => ({ ...prev, [k]: e.target.value as LaborDept | '' }))}
                >
                  <option value="">Choose…</option>
                  <option value="packaging">Packaging</option>
                  <option value="production">Production</option>
                  <option value="ignore">Leave out</option>
                </select>
              </div>
            )
          })}
          <div className="flex gap-2 mt-3">
            <button
              className="btn-primary" onClick={saveAssignments}
              disabled={unknownList.some(p => !choices[nameKey(p.name)])}
            >Save and apply</button>
            <button className="btn-secondary" onClick={() => setPending(null)}>Cancel</button>
          </div>
        </div>
      )}

      {loading && <div className="text-bark-800/60 mb-3">Loading orders…</div>}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
        <StatCard label="Expected labor hours" value={h1(pack.expectedHours + shape.workcellHours + mixExpected + bakeExpected)}
          sub={`pack ${h1(pack.expectedHours)} · shape ${h1(shape.workcellHours)} · mix ${h1(mixExpected)} · bake ${h1(bakeExpected)}`} />
        <StatCard label="Actual labor hours" value={totalHours !== null ? h1(totalHours) : '—'}
          sub={hasHours ? `packing ${h1(packHours ?? 0)} · production ${h1(prodHours ?? 0)}` : 'Upload the Gusto file'} />
        <div className="card p-4">
          <div className="text-xs uppercase tracking-wide text-bark-800/60">Labor efficiency</div>
          <div className="font-display text-3xl mt-1" style={{ color: STATUS_COLOR[overallStatus] }}>
            {overallPct === null ? '—' : `${overallPct.toFixed(0)}%`}
          </div>
          <div className="text-xs text-bark-800/60 mt-1">
            {counted.length ? `counts: ${counted.map(x => x.label).join(', ')}` : 'enter actual hours'}
            {missingDepts.length > 0 && counted.length > 0 ? ` (no actuals yet: ${missingDepts.join(', ')})` : ''}
          </div>
        </div>
        <div className="card p-4">
          <div className="text-xs uppercase tracking-wide text-bark-800/60">CPLH (net contribution per labor hour)</div>
          <div className="font-display text-3xl mt-1" style={{ color: st ? KPI_COLOR[st.cplh] : undefined }}>
            {dn && dn.cplh !== null ? `$${dn.cplh.toFixed(0)}` : '—'}
          </div>
          <div className="text-xs text-bark-800/60 mt-1">
            {dn
              ? `net ${money(dn.netContribution)} = ${money(dn.grossContribution)} gross − ${money(dn.laborDollars)} labor (gross is after ${money(dn.distribution)} distribution, ${money(dn.ingredients)} projected ingredients, ${money(dn.packaging)} packaging)`
              : 'Upload the Gusto file'}
          </div>
        </div>
      </div>

      {dn && st && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
          <div className="card p-4">
            <div className="text-xs uppercase tracking-wide text-bark-800/60">Production CPLH</div>
            <div className="font-display text-2xl mt-1" style={{ color: KPI_COLOR[st.prodCplh] }}>{dn.prodCplh !== null ? `$${dn.prodCplh.toFixed(0)}` : '—'}</div>
            <div className="text-xs text-bark-800/60 mt-1">excludes pack hours</div>
          </div>
          <div className="card p-4">
            <div className="text-xs uppercase tracking-wide text-bark-800/60">Labor %</div>
            <div className="font-display text-2xl mt-1" style={{ color: KPI_COLOR[st.laborPct] }}>{dn.laborPct !== null ? `${dn.laborPct.toFixed(1)}%` : '—'}</div>
            <div className="text-xs text-bark-800/60 mt-1">{money(dn.laborDollars)} of {money(dn.revenue)}{dn.overtimeDollars > 0 ? ` · includes ${money(dn.overtimeDollars)} overtime` : ''}</div>
          </div>
          <div className="card p-4">
            <div className="text-xs uppercase tracking-wide text-bark-800/60">Net contribution %</div>
            <div className="font-display text-2xl mt-1" style={{ color: KPI_COLOR[st.netPct] }}>{dn.netPct !== null ? `${dn.netPct.toFixed(1)}%` : '—'}</div>
            <div className="text-xs text-bark-800/60 mt-1">actual distribution · ingredients projected at {distro.ingredientsDayPct}%</div>
          </div>
          <div className="card p-4">
            <div className="text-xs uppercase tracking-wide text-bark-800/60">Revenue</div>
            <div className="font-display text-2xl mt-1">{money(dn.revenue)}</div>
            <div className="text-xs text-bark-800/60 mt-1">
              {invoices} invoices{extraRevenue > 0 ? ` · includes ${money(extraRevenue)} challah, Sicilians, JetBlue sliders and farmers market` : ''} · weekly view uses actual distribution and ingredient costs
            </div>
          </div>
        </div>
      )}

      {(shape.sourActual !== null || autoExtras.length > 0) && (
        <div className="card p-4 mb-6 text-sm text-bark-800/80">
          <div className="font-medium text-bark-900 mb-1">From David's "What was made"</div>
          {shape.sourActual !== null && (
            <div>Shaping uses his actual {Math.round(shape.sourActual)} sourdough pieces instead of the {Math.round(shape.sourOrdered)} ordered.</div>
          )}
          {autoExtras.map(x => (
            <div key={x.id}>Added to extra production: {Math.round(x.units)} × {x.project}</div>
          ))}
        </div>
      )}


      <div className="card p-5 mb-6">
        <div className="font-display text-lg text-bark-900 mb-3">Full production day</div>
        <StackedBar title="Expected" segments={expSegments} scale={barScale} />
        <StackedBar title={hasHours ? 'Actual (Gusto total)' : 'Actual (upload Gusto hours for the total)'} segments={actSegments} scale={barScale} />
        <Legend />
        <div className="text-xs mt-2" style={{ color: overCounted ? STATUS_COLOR.poor : undefined }}>
          {overCounted
            ? 'The department hours add up to more than the Gusto total. Check the hours entered below.'
            : <span className="text-bark-800/50">"Other" is whatever is left of the Gusto total: cleaning, support and any department with no hours entered.</span>}
        </div>
      </div>

      <div className="card p-5 mb-6">
        <div className="font-display text-lg text-bark-900 mb-4">Department performance</div>
        <EffBar label="Packing (incl. slicing)" expected={pack.expectedHours} actual={packHours} standards={standards} />
        <EffBar
          label="Shaping" expected={shape.workcellHours} actual={wcActual} standards={standards}
          note={[wcActual === null ? 'Enter actual shaping workcell hours below. ' : '', shape.extraWorkcellHours > 0 ? `Includes ${h1(shape.extraWorkcellHours)} h of extra production.` : ''].join('')}
        />
        <EffBar
          label="Mixing" expected={mixExpected} actual={mixHoursActual} standards={standards}
          note={mixHoursActual === null
            ? 'No mix log for this day yet (Production page → Mix Log).'
            : `${Math.round(mixKgUsed)} kg ${kgLogged > 0 ? 'logged' : 'planned'} · ${(mixKgUsed / mixHoursActual).toFixed(0)} kg per mix hour (standard ${standards.mixKgPerHour}).`}
        />
        <EffBar
          label="Baking (oven hours)" expected={bakeExpected} actual={bakeActual} standards={standards}
          note={bakeActual === null ? 'No oven log found for this day. Enter rack and deck oven hours below. ' : `Rack ${h1(rackActual ?? 0)} of ${h1(mixBake.rackHours)} h${rackLogged !== null && !(parseFloat(rackHrs) > 0) ? ' (from the oven log sheet)' : ''}${deckActual !== null ? ` · deck ${h1(deckActual)} of ${h1(mixBake.deckHours)} h` : ''}.`}
        />
        <div className="text-xs text-bark-800/50">
          Cleaning and support have no standard yet, so they show as "Other" in the bar above.
        </div>
      </div>

      <div className="card p-5 mb-6">
        <div className="font-display text-lg text-bark-900 mb-3">Your inputs for the day</div>
        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <label className="label">Actual shaping workcell hours</label>
            <input className="input" type="number" min="0" step="0.25" value={workcell} onChange={e => setWorkcell(e.target.value)}
              placeholder="e.g. 13 (2 people × 2 h + 3 people × 3 h)" />
          </div>
          <div>
            <label className="label">Actual rack oven hours (blank = use the oven log sheet{rackLogged !== null ? `: ${h1(rackLogged)} h` : ''})</label>
            <input className="input" type="number" min="0" step="0.25" value={rackHrs} onChange={e => setRackHrs(e.target.value)}
              placeholder={`Planned: ${h1(mixBake.rackHours)}`} />
          </div>
          <div>
            <label className="label">Actual deck oven hours (oven running time)</label>
            <input className="input" type="number" min="0" step="0.25" value={deckHrs} onChange={e => setDeckHrs(e.target.value)}
              placeholder={`Planned: ${h1(mixBake.deckHours)}`} />
          </div>
          <div>
            <label className="label">Revenue override (optional, e.g. from FreshBooks)</label>
            <input className="input" type="number" min="0" step="0.01" value={revOverride} onChange={e => setRevOverride(e.target.value)}
              placeholder={`OMS total: ${money(revenue)}`} />
          </div>
          <div>
            <label className="label">Revenue from deliveries on (blank = the usual: {usualDates.map(d => format(parseISO(d), 'EEE MMM d')).join(' + ')})</label>
            <input className="input" type="date" value={deliveryPick} onChange={e => setDeliveryPick(e.target.value)} />
            {deliveryOverlap && <p className="text-xs text-red-700 mt-1">{deliveryOverlap}</p>}
          </div>
          <div>
            <label className="label">Farmers market today</label>
            <select className="input" value={fmChoice} onChange={e => setFmChoice(e.target.value as 'auto' | 'yes' | 'no')}>
              <option value="auto">Automatic ({market.auto && market.on ? 'market order found' : 'no market order'})</option>
              <option value="yes">Yes: add {money(standards.farmersMarketRevenue)} revenue</option>
              <option value="no">No market</option>
            </select>
          </div>
        </div>
        <p className="text-xs text-bark-800/50 mt-3">Mixing hours and kilos are not typed here. They come from the Mix Log on the Production page.</p>
        <div className="grid md:grid-cols-3 gap-4 mt-4">
          {(['general', 'packaging', 'production'] as const).map(k => (
            <div key={k}>
              <label className="label">{k === 'general' ? 'Notes — day overall' : k === 'packaging' ? 'Notes — packing variance' : 'Notes — production variance'}</label>
              <textarea className="input" rows={3} value={notes[k]} onChange={e => setNotes(prev => ({ ...prev, [k]: e.target.value }))} />
            </div>
          ))}
        </div>
        <button className="btn-primary flex items-center gap-2 mt-4" onClick={saveDetails}>
          <Save className="w-4 h-4" /> Save
        </button>
      </div>

      {day?.people && day.people.length > 0 && (
        <details className="card p-4 mb-6">
          <summary className="cursor-pointer text-sm text-bark-800/70">Who is counted where ({day.people.length} people) · change for this day</summary>
          <p className="text-xs text-bark-800/60 mt-3">
            Use the dropdowns if someone worked somewhere different today. If they worked in both, click Split and enter how many hours went to the other department. A change here applies to this day only. To change a person's usual department, use the Standards &amp; Roster tab.
          </p>
          <table className="table-base mt-3">
            <thead><tr><th>Name</th><th>Department (this day)</th><th style={{ textAlign: 'right' }}>Hours</th><th /></tr></thead>
            <tbody>
              {day.people.map((p, i) => {
                const firstOfName = day.people!.findIndex(x => x.name === p.name)
                const isSecondRow = firstOfName !== i
                const hasTwoRows = day.people!.filter(x => x.name === p.name).length > 1
                const otherLabel = p.dept === 'production' ? 'packaging' : 'production'
                return (
                  <tr key={`${p.name}-${i}`}>
                    <td>{p.name}{hasTwoRows ? <span className="text-xs text-bark-800/50"> ({isSecondRow ? 'split, 2nd part' : 'split, 1st part'})</span> : null}</td>
                    <td>
                      <select className="input w-40" value={p.dept} onChange={e => changeDayDept(i, e.target.value as LaborDept)}>
                        <option value="packaging">Packaging</option>
                        <option value="production">Production</option>
                        <option value="ignore">Leave out</option>
                      </select>
                    </td>
                    <td style={{ textAlign: 'right' }}>{h2(p.hours)}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {splitIndex === i ? (
                        <span className="inline-flex items-center gap-2">
                          <input type="number" min="0" step="0.25" className="input w-20" placeholder="hours" value={splitValue}
                            onChange={e => setSplitValue(e.target.value)} autoFocus />
                          <span className="text-xs text-bark-800/60">hours in {otherLabel}</span>
                          <button type="button" className="btn-primary" onClick={() => splitDayRow(i, parseFloat(splitValue))}>Apply</button>
                          <button type="button" className="btn-secondary" onClick={() => { setSplitIndex(null); setSplitValue('') }}>Cancel</button>
                        </span>
                      ) : (
                        <>
                          {(p.dept === 'packaging' || p.dept === 'production') && (
                            <button type="button" className="text-xs text-wheat-600 hover:text-wheat-700" onClick={() => { setSplitIndex(i); setSplitValue('') }}>Split</button>
                          )}
                          {isSecondRow && (
                            <button type="button" className="text-xs text-wheat-600 hover:text-wheat-700 ml-3" onClick={() => joinDayRows(i)}>Join back</button>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </details>
      )}
    </div>
  )
}

// ─── SETTINGS ────────────────────────────────────────────────────────────────
function SettingsTab({
  standards, setStandards, roster, setRoster, products, shapeMap, setShapeMap, customers,
}: {
  standards: LaborStandards
  setStandards: (s: LaborStandards) => void
  roster: Roster
  setRoster: (r: Roster) => void
  products: Product[]
  shapeMap: ShapeMap
  setShapeMap: (m: ShapeMap) => void
  customers: Customer[]
}) {
  const [draft, setDraft] = useState<LaborStandards>(standards)
  const [exclText, setExclText] = useState(standards.excludedCustomers.join(', '))
  const [marketList, setMarketList] = useState<string[]>(standards.marketCustomers)
  const [marketSearch, setMarketSearch] = useState('')
  const [zeroOkText, setZeroOkText] = useState(standards.zeroPriceOk.join(', '))
  const [ovenUrlText, setOvenUrlText] = useState(standards.ovenCsvUrls.join('\n'))
  const [typeSearch, setTypeSearch] = useState('')
  useEffect(() => {
    setDraft(standards)
    setExclText(standards.excludedCustomers.join(', '))
    setMarketList(standards.marketCustomers)
    setZeroOkText(standards.zeroPriceOk.join(', '))
    setOvenUrlText(standards.ovenCsvUrls.join('\n'))
  }, [standards])

  // One row per product name (the database can hold duplicate names); a choice applies to all of them.
  const typeRows = useMemo(() => {
    const groups = new Map<string, { key: string; name: string; ids: string[] }>()
    products
      .filter(p => p.active !== false && !p.isSchripps)
      .forEach(p => {
        const key = p.name.trim().toLowerCase()
        const g = groups.get(key)
        if (g) g.ids.push(p.id)
        else groups.set(key, { key, name: p.name, ids: [p.id] })
      })
    const q = typeSearch.trim().toLowerCase()
    return Array.from(groups.values())
      .map(g => {
        const auto = shapeClassOf(g.name)
        const chosen = (shapeMap[g.ids[0]] || '') as ShapeClass | ''
        return { ...g, auto, chosen, needsReview: !chosen && auto === 'other' }
      })
      .filter(r => !q || r.name.toLowerCase().includes(q))
      .sort((a, b) => Number(b.needsReview) - Number(a.needsReview) || a.name.localeCompare(b.name))
  }, [products, shapeMap, typeSearch])

  async function setType(ids: string[], v: ShapeClass | '') {
    const next: ShapeMap = { ...shapeMap }
    ids.forEach(id => { if (v) next[id] = v; else delete next[id] })
    try {
      await laborDb.saveShapeMap(next)
      setShapeMap(next)
    } catch {
      toast.error('Could not save')
    }
  }

  const num = (v: string) => (v === '' ? 0 : parseFloat(v) || 0)
  const field = (label: string, key: keyof Omit<LaborStandards, 'shapeCoefficients' | 'freshDirectMatch' | 'excludedCustomers' | 'marketCustomers' | 'zeroPriceOk' | 'groupMinutes' | 'ovenCsvUrls'>, hint?: string) => (
    <div>
      <label className="label">{label}</label>
      <input className="input" type="number" step="any" value={draft[key]} onChange={e => setDraft({ ...draft, [key]: num(e.target.value) })} />
      {hint && <div className="text-xs text-bark-800/50 mt-1">{hint}</div>}
    </div>
  )

  async function save() {
    const next: LaborStandards = {
      ...draft,
      excludedCustomers: exclText.split(',').map(s => s.trim()).filter(Boolean),
      marketCustomers: marketList,
      zeroPriceOk: zeroOkText.split(',').map(s => s.trim()).filter(Boolean),
      ovenCsvUrls: ovenUrlText.split('\n').map(s => s.trim()).filter(Boolean),
    }
    try {
      await laborDb.saveStandards(next)
      setStandards(next)
      toast.success('Standards saved')
    } catch {
      toast.error('Could not save')
    }
  }

  async function updateRoster(next: Roster) {
    try {
      await laborDb.saveRoster(next)
      setRoster(next)
    } catch {
      toast.error('Could not save roster')
    }
  }

  const people = Object.entries(roster).sort((a, b) => a[1].name.localeCompare(b[1].name))

  return (
    <div>
      <div className="card p-5 mb-6">
        <div className="font-display text-lg text-bark-900 mb-1">Packing standards</div>
        <p className="text-xs text-bark-800/60 mb-3">Starting values come from your KPI SOP. Slice times are in minutes (45 s = 0.75).</p>
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          {field('Minutes per invoice', 'invoiceMin')}
          {field('Extra minutes per FreshDirect invoice', 'freshDirectExtraMin')}
          {field('Thick slice (min / unit)', 'thickSliceMin')}
          {field('Regular slice (min / unit)', 'regularSliceMin')}
          {field('Bun slice (min / unit)', 'bunSliceMin')}
        </div>
        <div className="grid md:grid-cols-2 gap-4 mt-4">
          <div>
            <label className="label">Customers left out of invoices and revenue</label>
            <input className="input" value={exclText} onChange={e => setExclText(e.target.value)} />
          </div>
        </div>
      </div>

      <div className="card p-5 mb-6">
        <div className="font-display text-lg text-bark-900 mb-1">Shaping standards</div>
        <p className="text-xs text-bark-800/60 mb-3">Hours per unit. Workcell hours = touch hours × the factor.</p>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {(Object.keys(draft.shapeCoefficients) as ShapeClass[]).map(k => (
            <div key={k}>
              <label className="label">{SHAPE_CLASS_LABELS[k]}</label>
              <input className="input" type="number" step="any" value={draft.shapeCoefficients[k]}
                onChange={e => setDraft({ ...draft, shapeCoefficients: { ...draft.shapeCoefficients, [k]: num(e.target.value) } })} />
            </div>
          ))}
          {field('Workcell factor', 'workcellFactor')}
        </div>
      </div>

      <div className="card p-5 mb-6">
        <div className="font-display text-lg text-bark-900 mb-1">Mixing and baking standards</div>
        <p className="text-xs text-bark-800/60 mb-3">
          Starting points from your 2026 KPI sheet and oven logs. Reset them from your own numbers after a few weeks of mix logs.
        </p>
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          {field('Dough kg per mix hour', 'mixKgPerHour', 'Typical ≈ 290, good days ≈ 375')}
          {field('Loaves per deck-oven hour', 'deckUnitsPerHour', 'Typical ≈ 53, good days 65+')}
        </div>
      </div>

      <div className="card p-5 mb-6">
        <div className="font-display text-lg text-bark-900 mb-1">Rack oven</div>
        <p className="text-xs text-bark-800/60 mb-3">
          Bake times follow the Newlight Baking Guide. Items that bake at a different time or temperature cannot share a rack, so racks are rounded up per group.
        </p>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
          {field('Load + unload per rack (min)', 'ovenTurnaroundMin', 'Logged bakes run about 6 min over the guide')}
          {field('Egg wash (min per rack)', 'eggWashMinPerRack', 'Buns and sliders in brioche and milk. 0 until measured')}
          {field('Seeding (min per rack)', 'seedMinPerRack', 'Seeded buns and sliders. 0 until measured')}
          {field('Depanning (min per rack)', 'depanMinPerRack', 'Pullmans. 0 until measured')}
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {OVEN_GROUPS.map(g => (
            <div key={g.id}>
              <label className="label">{g.label} ({g.tempF}°F, min)</label>
              <input className="input" type="number" step="any" value={draft.groupMinutes?.[g.id] ?? g.minutes}
                onChange={e => setDraft({ ...draft, groupMinutes: { ...(draft.groupMinutes || {}), [g.id]: num(e.target.value) } })} />
            </div>
          ))}
        </div>
        <div className="mt-4">
          <label className="label">Oven log sheet links (published CSV, one per line)</label>
          <textarea className="input" rows={3} value={ovenUrlText} onChange={e => setOvenUrlText(e.target.value)} />
          <p className="text-xs text-bark-800/50 mt-1">The rack and deck tabs are told apart by their column headings. Only Google Sheets "Publish to web" links work.</p>
        </div>
      </div>

      <div className="card p-5 mb-6">
        <div className="font-display text-lg text-bark-900 mb-3">Targets and planning</div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {field('Green at or above (%)', 'effGreen')}
          {field('Amber at or above (%)', 'effAmber', 'Below this is red')}
          {field('Shift length (hours)', 'shiftHours', 'Used for "≈ people"')}
        </div>
        <div className="font-medium text-bark-900 mt-5 mb-1">Pay and dashboard targets</div>
        <p className="text-xs text-bark-800/60 mb-3">
          Starting values. Green and amber lines for the KPI cards and the dashboard. CPLH is net contribution per labor hour.
        </p>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {field('Default hourly rate ($)', 'defaultHourlyRate', 'For anyone with no rate of their own')}
          {field('Overtime pay multiplier (×)', 'overtimeMultiplier', 'Time-and-a-half = 1.5. Applies to the overtime hours Gusto reports')}
          {field('CPLH green at or above ($)', 'cplhGreen')}
          {field('CPLH amber at or above ($)', 'cplhAmber')}
          {field('Production CPLH green ($)', 'prodCplhGreen')}
          {field('Production CPLH amber ($)', 'prodCplhAmber')}
          {field('Labor % green at or below', 'laborPctGreen', 'Target 16–18')}
          {field('Labor % amber at or below', 'laborPctAmber', 'Above this is red')}
          {field('Net % green at or above', 'netPctGreen')}
          {field('Net % amber at or above', 'netPctAmber')}
          {field('Avg invoice green ($)', 'avgInvoiceGreen')}
          {field('Avg invoice amber ($)', 'avgInvoiceAmber')}
        </div>
        <div className="font-medium text-bark-900 mt-5 mb-1">Prices for items sold without an order</div>
        <p className="text-xs text-bark-800/60 mb-3">
          Counted as revenue from the pieces David records on the Mix Log ("What was made"). They have no distributor fee.
        </p>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {field("6' challah ($ each)", 'challah6Price')}
          {field("3' challah ($ each)", 'challah3Price')}
          {field('Sicilian ($ each)', 'sicilianPrice')}
          {field('JetBlue slider ($ each)', 'jetblueSliderPrice', 'Invoiced separately in FreshBooks; counted on the days they are made')}
          {field('Farmers market day ($)', 'farmersMarketRevenue', 'Direct sales, not invoiced')}
        </div>
        <div className="grid md:grid-cols-2 gap-4 mt-4">
          <div>
            <label className="label">Farmers markets (customers sold to directly, not invoiced)</label>
            <div className="flex flex-wrap gap-2 mb-2">
              {marketList.length === 0 && <span className="text-xs text-bark-800/50">None selected</span>}
              {marketList.map(m => (
                <span key={m} className="inline-flex items-center gap-1 rounded-full bg-wheat-100 border border-wheat-400/40 px-3 py-1 text-xs">
                  {m}
                  <button type="button" aria-label={`Remove ${m}`} onClick={() => setMarketList(marketList.filter(x => x !== m))}>×</button>
                </span>
              ))}
            </div>
            <input className="input" value={marketSearch} onChange={e => setMarketSearch(e.target.value)} placeholder="Search customers to mark as a market" />
            {marketSearch.trim().length > 0 && (
              <div className="card mt-1 max-h-48 overflow-y-auto">
                {customers
                  .filter(c => c.name.toLowerCase().includes(marketSearch.trim().toLowerCase()) && !marketList.includes(c.name.toLowerCase()))
                  .slice(0, 8)
                  .map(c => (
                    <button key={c.id} type="button" className="block w-full text-left px-3 py-2 text-sm hover:bg-wheat-100"
                      onClick={() => { setMarketList([...marketList, c.name.toLowerCase()]); setMarketSearch('') }}>
                      Mark {c.name} as a market
                    </button>
                  ))}
              </div>
            )}
            <p className="text-xs text-bark-800/50 mt-1">
              A day with an order from a market gets the market revenue and no extra invoice. Click Save standards to keep changes.
            </p>
          </div>
          <div>
            <label className="label">Customers where a $0 price is expected (no warning)</label>
            <input className="input" value={zeroOkText} onChange={e => setZeroOkText(e.target.value)} />
          </div>
        </div>
        <button className="btn-primary flex items-center gap-2 mt-4" onClick={save}>
          <Save className="w-4 h-4" /> Save standards
        </button>
      </div>

      <div className="card p-5 mb-6">
        <div className="font-display text-lg text-bark-900 mb-1">Product types (for shaping)</div>
        <p className="text-xs text-bark-800/60 mb-3">
          Each product counts toward one shaping type. "Auto" is a guess from the product name. Pick a type only where the
          guess is wrong. Products with no clear type are listed first.
        </p>
        <input className="input mb-3 w-64" placeholder="Search products" value={typeSearch} onChange={e => setTypeSearch(e.target.value)} />
        <div style={{ maxHeight: 420, overflowY: 'auto' }}>
          <table className="table-base">
            <thead><tr><th>Product</th><th>Type</th></tr></thead>
            <tbody>
              {typeRows.map(r => (
                <tr key={r.key}>
                  <td>{r.name}{r.needsReview && <span className="badge-ember ml-2">review</span>}</td>
                  <td>
                    <select className="input w-56" value={r.chosen} onChange={e => setType(r.ids, e.target.value as ShapeClass | '')}>
                      <option value="">{`Auto (${SHAPE_CLASS_LABELS[r.auto]})`}</option>
                      {SHAPE_CLASSES.map(c => <option key={c} value={c}>{SHAPE_CLASS_LABELS[c]}</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card p-5">
        <div className="font-display text-lg text-bark-900 mb-1">Roster</div>
        <p className="text-xs text-bark-800/60 mb-3">
          Who counts as Packaging, Production, or is left out, and what each person is paid per hour. New names from a Gusto
          upload are added here automatically. Leave a rate blank to use the default rate.
        </p>
        {people.length === 0 ? (
          <div className="text-sm text-bark-800/60">No one yet. Upload a Gusto file on the Daily Performance tab.</div>
        ) : (
          <table className="table-base">
            <thead><tr><th>Name</th><th>Department</th><th>Rate ($/hour)</th><th /></tr></thead>
            <tbody>
              {people.map(([k, p]) => (
                <tr key={k}>
                  <td>{p.name}</td>
                  <td>
                    <select className="input w-40" value={p.dept}
                      onChange={e => updateRoster({ ...roster, [k]: { ...p, dept: e.target.value as LaborDept } })}>
                      <option value="packaging">Packaging</option>
                      <option value="production">Production</option>
                      <option value="ignore">Leave out</option>
                    </select>
                  </td>
                  <td>
                    <input
                      key={`${k}-${p.rate ?? ''}`} className="input w-28" type="number" min="0" step="0.25"
                      defaultValue={p.rate ?? ''} placeholder={String(standards.defaultHourlyRate)}
                      onBlur={e => {
                        const v = parseFloat(e.target.value)
                        const rate = Number.isFinite(v) && v > 0 ? v : null
                        if (rate !== (p.rate ?? null)) updateRoster({ ...roster, [k]: { ...p, rate } })
                      }}
                    />
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <button className="btn-ghost" onClick={() => { const n = { ...roster }; delete n[k]; updateRoster(n) }}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
