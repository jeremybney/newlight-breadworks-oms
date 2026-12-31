// Computes and saves one day's KPI summary on the server (the same numbers the Labor page saves when an admin opens it).
// It reads Firestore with firebase-admin and calls the SAME pure function the Labor page uses (computeDayKpi),
// so there is no second copy of the business logic. It only ever writes laborDays/{date}.kpi.
import { computeDayKpi, DaySnapshot, sameSnapshot } from './kpi'
import { LaborDay, MixLogDay, Roster, ShapeMap, deliveryDatesOf, mergeStandards } from './labor'
import { OvenDay, OvenLoad, parseOvenCsv, summarizeOvenDay } from './oven'
import { PRODUCTS as STATIC_PRODUCTS } from './products'

function clean<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (_k, v) => (v === undefined ? null : v)))
}

function allowedOvenUrl(u: string): boolean {
  try {
    const x = new URL(u)
    return x.protocol === 'https:' && x.hostname === 'docs.google.com' && x.pathname.startsWith('/spreadsheets/d/e/') && x.searchParams.get('output') === 'csv'
  } catch { return false }
}

/** The crew's oven log for one day, or null when it could not be read (the caller then does not save a summary). */
async function loadOvenDay(urls: string[], date: string): Promise<{ day: OvenDay | null; ok: boolean }> {
  if (!urls.length) return { day: null, ok: true }
  const loads: OvenLoad[] = []
  let ok = true
  await Promise.all(urls.slice(0, 4).map(async u => {
    if (!allowedOvenUrl(u)) { ok = false; return }
    try {
      const res = await fetch(u, { cache: 'no-store', redirect: 'follow', signal: AbortSignal.timeout(8000) })
      if (!res.ok) { ok = false; return }
      const parsed = parseOvenCsv(await res.text())
      if (!parsed) { ok = false; return }
      loads.push(...parsed.loads.filter(l => l.date === date))
    } catch { ok = false }
  }))
  loads.sort((a, b) => a.start.localeCompare(b.start))
  return { day: summarizeOvenDay(loads), ok }
}

export type SnapshotResult =
  | { status: 'saved'; snapshot: DaySnapshot }
  | { status: 'unchanged' }
  | { status: 'no-hours' }
  | { status: 'skipped'; reason: string }

export async function refreshDaySnapshot(db: any, date: string): Promise<SnapshotResult> {
  const dayRef = db.collection('laborDays').doc(date)
  const daySnap = await dayRef.get()
  if (!daySnap.exists || !daySnap.data()?.uploadedAt) return { status: 'no-hours' }
  const day = { date, ...daySnap.data() } as LaborDay

  const [stdSnap, rosterSnap, shapeSnap, mixSnap] = await db.getAll(
    db.collection('laborConfig').doc('standards'), db.collection('laborConfig').doc('roster'),
    db.collection('laborConfig').doc('shapeMap'), db.collection('mixLogs').doc(date),
  )
  const standards = mergeStandards(stdSnap.exists ? stdSnap.data() : null)
  const roster: Roster = rosterSnap.exists ? (rosterSnap.data().people || {}) : {}
  const shapeMap: ShapeMap = shapeSnap.exists ? (shapeSnap.data().map || {}) : {}
  const mixLog: MixLogDay | null = mixSnap.exists
    ? ({ ...mixSnap.data(), date, people: mixSnap.data().people || [], doughs: mixSnap.data().doughs || {} } as MixLogDay)
    : null

  const dates = deliveryDatesOf(date, day)
  const [orderSnap, custSnap, prodSnap] = await Promise.all([
    db.collection('orders').where('deliveryDate', 'in', dates).get(),
    db.collection('customers').get(),
    db.collection('products').get(),
  ])
  const orders = orderSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }))
  const customers = custSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }))
  if (!customers.length) return { status: 'skipped', reason: 'no customers loaded' }

  // Same rule as the app's product list: Firestore is the source of truth when complete, otherwise merge in the built-in list.
  const fsProducts = prodSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }))
  const products = fsProducts.length >= STATIC_PRODUCTS.length
    ? fsProducts.filter((p: any) => p.active !== false)
    : [...fsProducts.filter((p: any) => p.active !== false), ...STATIC_PRODUCTS.filter(p => !new Set(fsProducts.map((x: any) => x.id)).has(p.id))]

  const oven = await loadOvenDay(standards.ovenCsvUrls || [], date)
  if (!oven.ok) return { status: 'skipped', reason: 'the oven log sheet could not be read' }

  const dk = computeDayKpi({ orders, customers, products, standards, shapeMap, roster, day, mixLog, ovenDay: oven.day } as any)
  if (!dk.snapshot) return { status: 'skipped', reason: 'no numbers to save' }
  if (sameSnapshot(day.kpi, dk.snapshot)) return { status: 'unchanged' }
  await dayRef.update({ kpi: clean({ ...dk.snapshot, savedAt: new Date().toISOString() }) })
  return { status: 'saved', snapshot: dk.snapshot }
}
