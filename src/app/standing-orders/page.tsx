'use client'
import { Fragment, useEffect, useMemo, useState } from 'react'
import AppShell from '@/components/layout/AppShell'
import { useAuth } from '@/lib/auth-context'
import { useProducts } from '@/lib/useProducts'
import { customersService } from '@/lib/db'
import { standingDb } from '@/lib/standingOrdersDb'
import { PlanCustomer, Plan, StandingItem, WEEKDAY_LABELS, planStandingOrders } from '@/lib/standingOrders'
import type { Customer } from '@/types'
import { addDays, format, parseISO } from 'date-fns'
import toast from 'react-hot-toast'
import { Plus, Save, Trash2, CalendarClock, Loader2 } from 'lucide-react'

const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0] // Monday first
const weekStartMon = (iso: string) => {
  const d = parseISO(iso); const dow = d.getDay()
  return format(addDays(d, dow === 0 ? -6 : 1 - dow), 'yyyy-MM-dd')
}

export default function StandingOrdersPage() {
  const { appUser } = useAuth()
  const isAdmin = appUser?.role === 'admin'
  const { products } = useProducts()
  const [customers, setCustomers] = useState<Customer[]>([])
  const [items, setItems] = useState<StandingItem[]>([])
  const [dirty, setDirty] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState('')
  const [addCustomerId, setAddCustomerId] = useState('')
  const [changeFor, setChangeFor] = useState<{ id: string; date: string } | null>(null)
  const [weekOf, setWeekOf] = useState(format(addDays(new Date(), 1), 'yyyy-MM-dd'))
  const [plan, setPlan] = useState<Plan | null>(null)
  const [planDates, setPlanDates] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  const [loadError, setLoadError] = useState('')
  const reload = async () => {
    // Customers and standing items load separately, so a problem with one never empties the other.
    const [c, s] = await Promise.allSettled([customersService.getAll(), standingDb.getAll()])
    if (c.status === 'fulfilled') setCustomers(c.value)
    if (s.status === 'fulfilled') setItems(s.value)
    const errs: string[] = []
    if (c.status === 'rejected') errs.push('customers: ' + (c.reason?.message || 'could not load'))
    if (s.status === 'rejected') errs.push('standing orders: ' + (s.reason?.message || 'could not load') + ' (check the Firestore rules for standingOrders)')
    setLoadError(errs.join(' | '))
    setDirty(new Set())
  }
  useEffect(() => {
    if (!isAdmin) return
    reload().finally(() => setLoading(false))
  }, [isAdmin])

  const customerById = useMemo(() => new Map(customers.map(c => [c.id, c])), [customers])
  const productById = useMemo(() => Object.fromEntries(products.map(p => [p.id, p])), [products])
  const standingCustomerIds = useMemo(
    () => Array.from(new Set(items.map(i => i.customerId))).sort((a, b) => (customerById.get(a)?.name || '').localeCompare(customerById.get(b)?.name || '')),
    [items, customerById],
  )
  const rows = items.filter(i => i.customerId === selected)
    .sort((a, b) => a.productName.localeCompare(b.productName) || (a.startDate || '').localeCompare(b.startDate || ''))

  const patch = (id: string, p: Partial<StandingItem>) => {
    setItems(prev => prev.map(i => (i.id === id ? { ...i, ...p } : i)))
    setDirty(prev => new Set(prev).add(id))
  }
  const setQty = (id: string, day: number, v: string) => {
    const it = items.find(i => i.id === id); if (!it) return
    const q = { ...(it.qty || {}) }
    const n = parseInt(v, 10)
    if (!n || n <= 0) delete q[String(day)]; else q[String(day)] = n
    patch(id, { qty: q })
  }
  const save = async (id: string) => {
    const it = items.find(i => i.id === id); if (!it) return
    try { await standingDb.save(it); setDirty(prev => { const n = new Set(prev); n.delete(id); return n }); toast.success('Saved') }
    catch { toast.error('Could not save') }
  }
  const remove = async (id: string) => {
    if (!window.confirm('Delete this standing item? Orders already created are not changed.')) return
    try { await standingDb.remove(id); setItems(prev => prev.filter(i => i.id !== id)) } catch { toast.error('Could not delete') }
  }
  const addProduct = async () => {
    const c = customerById.get(selected); const p = products[0]
    if (!c || !p) return
    const it: StandingItem = { id: standingDb.newId(), customerId: c.id, customerName: c.name, productId: p.id, productName: p.name, qty: {} }
    try { await standingDb.save(it); setItems(prev => [...prev, it]) } catch { toast.error('Could not add') }
  }
  const startCustomer = () => { if (addCustomerId) { setSelected(addCustomerId); setAddCustomerId('') } }
  const applyChangeFrom = async () => {
    if (!changeFor) return
    const old = items.find(i => i.id === changeFor.id); if (!old || !changeFor.date) return
    if (old.startDate && changeFor.date <= old.startDate) return toast.error('Pick a date after this row starts')
    try {
      const copy: StandingItem = { ...old, id: standingDb.newId(), startDate: changeFor.date, endDate: old.endDate }
      await standingDb.save({ ...old, endDate: format(addDays(parseISO(changeFor.date), -1), 'yyyy-MM-dd') })
      await standingDb.save(copy)
      setChangeFor(null); await reload()
      toast.success(`New row starts ${changeFor.date}. Edit its quantities and save.`)
    } catch { toast.error('Could not save the change') }
  }

  const weekDates = useMemo(() => { const m = weekStartMon(weekOf); return Array.from({ length: 7 }, (_, i) => format(addDays(parseISO(m), i), 'yyyy-MM-dd')) }, [weekOf])
  const doPreview = async () => {
    setBusy(true)
    try {
      const existing = await standingDb.ordersFor(weekDates)
      const pc: PlanCustomer[] = customers.map(c => ({ id: c.id, name: c.name, active: c.active, pricing: c.pricing, slicing: c.slicing, fuelSurchargeDefault: c.fuelSurchargeDefault, ccSurchargeDefault: c.ccSurchargeDefault }))
      setPlan(planStandingOrders({ items, customers: pc, products: productById, existing, dates: weekDates, canCreate: () => true }))
      setPlanDates(weekDates)
    } catch { toast.error('Could not build the preview') } finally { setBusy(false) }
  }
  const doApply = async () => {
    if (!plan) return
    setBusy(true)
    try {
      const r = await standingDb.apply(plan)
      toast.success(`${r.created} created, ${r.updated} updated, ${r.cancelled} cancelled`)
      setPlan(null)
    } catch { toast.error('Something failed part-way. Run the preview again to see what is left.') } finally { setBusy(false) }
  }

  if (!isAdmin) return <AppShell><div className="card p-8 max-w-lg">Standing orders are for admins.</div></AppShell>
  const addable = customers.filter(c => !standingCustomerIds.includes(c.id)).sort((a, b) => a.name.localeCompare(b.name))
  const sel = customerById.get(selected)

  return (
    <AppShell>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div>
          <h1 className="section-header">Standing Orders</h1>
          <p className="text-bark-800/60 text-sm">
            The weekly order sheet. Orders for the coming Monday–Sunday are created every Friday at 12 PM, and each invoice is created the day before delivery.
          </p>
        </div>
      </div>

      <div className="card p-4 mb-5">
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <div className="text-xs text-bark-800/60 mb-1">Week of</div>
            <input type="date" className="input w-44" value={weekOf} onChange={e => { setWeekOf(e.target.value); setPlan(null) }} />
          </div>
          <button className="btn-secondary flex items-center gap-2" onClick={doPreview} disabled={busy || !items.length}>
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <CalendarClock className="w-4 h-4" />} Preview this week
          </button>
          <span className="text-xs text-bark-800/60">Catch-up tool: creates any missing orders and updates untouched ones for {format(parseISO(planDates[0] || weekDates[0]), 'MMM d')} – {format(parseISO(planDates[6] || weekDates[6]), 'MMM d')}.</span>
        </div>
        {plan && (
          <div className="mt-4 text-sm">
            <div className="mb-2"><b>{plan.create.length}</b> to create, <b>{plan.update.length}</b> to update, <b>{plan.cancel.length}</b> to cancel, {plan.unchanged} already correct, {plan.skipped.length} skipped.</div>
            {plan.create.length > 0 && <details className="mb-2"><summary className="cursor-pointer">Orders to create</summary>
              <ul className="list-disc ml-5">{plan.create.map(o => <li key={o.customerId + o.deliveryDate}>{o.deliveryDate} · {o.customerName} · {o.items.reduce((s, i) => s + i.quantity, 0)} units{o.zeroPriced.length ? ` · no price: ${o.zeroPriced.join(', ')}` : ''}</li>)}</ul></details>}
            {plan.skipped.length > 0 && <details className="mb-2"><summary className="cursor-pointer">Skipped</summary>
              <ul className="list-disc ml-5">{plan.skipped.map((s, i) => <li key={i}>{s.deliveryDate} · {s.customerName}: {s.reason}</li>)}</ul></details>}
            <button className="btn-primary" onClick={doApply} disabled={busy || (!plan.create.length && !plan.update.length && !plan.cancel.length)}>Create / update these orders</button>
          </div>
        )}
      </div>

      {loadError && <div className="card p-3 mb-4 text-sm" style={{ color: '#c0392b' }}>Could not load everything: {loadError}</div>}
      {loading ? <div className="card p-6">Loading…</div> : (
        <div className="grid gap-4 md:grid-cols-[240px_1fr]">
          <div className="card p-3">
            <div className="text-xs text-bark-800/60 mb-2">Customers with standing orders ({standingCustomerIds.length})</div>
            <div className="flex flex-col gap-1 mb-3 max-h-[60vh] overflow-y-auto">
              {standingCustomerIds.map(id => (
                <button key={id} onClick={() => setSelected(id)}
                  className={`text-left px-2 py-1.5 rounded text-sm ${selected === id ? 'bg-wheat-400/30 font-semibold' : 'hover:bg-cream-200'}`}>
                  {customerById.get(id)?.name || items.find(i => i.customerId === id)?.customerName}
                </button>
              ))}
            </div>
            <select className="input w-full mb-2" value={addCustomerId} onChange={e => setAddCustomerId(e.target.value)}>
              <option value="">Add a customer…</option>
              {addable.map(c => <option key={c.id} value={c.id}>{c.name}{c.active === false ? ' (inactive)' : ''}</option>)}
            </select>
            <button className="btn-secondary w-full" onClick={startCustomer} disabled={!addCustomerId}>Add</button>
          </div>

          <div className="card p-4 overflow-x-auto">
            {!selected ? <div className="text-sm text-bark-800/60">Pick a customer on the left.</div> : (
              <>
                <div className="flex items-center justify-between mb-3">
                  <h2 className="font-display text-lg">{sel?.name}</h2>
                  <button className="btn-primary flex items-center gap-2" onClick={addProduct}><Plus className="w-4 h-4" /> Add product</button>
                </div>
                {sel && (sel.fuelSurchargeDefault || sel.ccSurchargeDefault) && (
                  <div className="text-xs text-bark-800/60 mb-2">
                    Adds {sel.fuelSurchargeDefault ? '$4 fuel surcharge' : ''}{sel.fuelSurchargeDefault && sel.ccSurchargeDefault ? ' and ' : ''}{sel.ccSurchargeDefault ? '3% card surcharge' : ''} (from the customer's details).
                  </div>
                )}
                <table className="w-full text-sm" style={{ minWidth: 980 }}>
                  <thead>
                    <tr className="text-left text-xs text-bark-800/60">
                      <th className="pr-2">Product</th>
                      {DAY_ORDER.map(d => <th key={d} className="px-1 text-center">{WEEKDAY_LABELS[d]}</th>)}
                      <th className="px-1">Starts</th><th className="px-1">Ends</th><th className="px-1">Only on dates</th><th className="px-1">Paused</th><th />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map(r => (
                      <Fragment key={r.id}>
                        <tr className={dirty.has(r.id) ? 'bg-wheat-400/10' : ''}>
                          <td className="pr-2 py-1">
                            <select className="input w-52" value={r.productId}
                              onChange={e => patch(r.id, { productId: e.target.value, productName: productById[e.target.value]?.name || '' })}>
                              {!productById[r.productId] && <option value={r.productId}>{r.productName} (not in product list)</option>}
                              {products.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                            </select>
                          </td>
                          {DAY_ORDER.map(d => (
                            <td key={d} className="px-1"><input className="input w-14 text-center" inputMode="numeric" value={r.qty?.[String(d)] ?? ''} onChange={e => setQty(r.id, d, e.target.value)} /></td>
                          ))}
                          <td className="px-1"><input type="date" className="input w-36" value={r.startDate || ''} onChange={e => patch(r.id, { startDate: e.target.value || undefined })} /></td>
                          <td className="px-1"><input type="date" className="input w-36" value={r.endDate || ''} onChange={e => patch(r.id, { endDate: e.target.value || undefined })} /></td>
                          <td className="px-1"><input className="input w-40" placeholder="2026-12-06, 2026-12-20" value={(r.onlyDates || []).join(', ')}
                            onChange={e => patch(r.id, { onlyDates: e.target.value.split(/[ ,]+/).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x)) })} /></td>
                          <td className="px-1 text-center"><input type="checkbox" checked={!!r.paused} onChange={e => patch(r.id, { paused: e.target.checked })} /></td>
                          <td className="px-1 whitespace-nowrap">
                            <button className="btn-secondary mr-1" onClick={() => save(r.id)} title="Save"><Save className="w-4 h-4" /></button>
                            <button className="btn-secondary mr-1" onClick={() => setChangeFor({ id: r.id, date: '' })} title="Change quantities from a date">Change from…</button>
                            <button className="btn-secondary" onClick={() => remove(r.id)} title="Delete"><Trash2 className="w-4 h-4" /></button>
                          </td>
                        </tr>
                        {changeFor?.id === r.id && (
                          <tr><td colSpan={13} className="py-2 bg-cream-200/50">
                            <span className="mr-2">New quantities start on</span>
                            <input type="date" className="input w-40 mr-2" value={changeFor.date} onChange={e => setChangeFor({ id: r.id, date: e.target.value })} />
                            <button className="btn-primary mr-2" onClick={applyChangeFrom} disabled={!changeFor.date}>Create new row</button>
                            <button className="btn-secondary" onClick={() => setChangeFor(null)}>Cancel</button>
                            <span className="ml-3 text-xs text-bark-800/60">This row ends the day before; the new row starts with the same quantities for you to edit.</span>
                          </td></tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
                {!rows.length && <div className="text-sm text-bark-800/60 mt-3">No products yet. Click Add product.</div>}
              </>
            )}
          </div>
        </div>
      )}
    </AppShell>
  )
}
