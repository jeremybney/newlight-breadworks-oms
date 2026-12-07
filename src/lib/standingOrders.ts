// Standing orders: the weekly order sheet, kept in the OMS. Pure logic (no database): decides which real orders to
// create, update, cancel or skip. Used by the Standing Orders page (client) and netlify/functions/standing-orders.ts (server).
//
// Rules (agreed with Ren):
//  - delivery day is the weekday; qty is per weekday (0 = Sunday ... 6 = Saturday)
//  - an item can have a start date, an end date, be paused, or be limited to specific dates
//  - a quantity change "from a date forward" = the old row gets an end date and a new row starts on that date
//  - orders for the coming Monday-Sunday are created on Friday; untouched auto-created orders follow later changes
//  - if any other order (by hand, email) already exists for that customer and date, nothing is created
//  - fuel surcharge ($4) and credit-card surcharge (3%) follow the flags on the customer
import { parseISO, getDay } from 'date-fns'

export const FUEL_SURCHARGE = 4
export const CC_PERCENT = 3
export const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export interface StandingItem {
  id: string
  customerId: string
  customerName: string
  productId: string
  productName: string
  qty: Record<string, number>      // '0' Sunday ... '6' Saturday
  slicing?: string                 // blank = the customer's usual slicing for the product
  startDate?: string
  endDate?: string
  paused?: boolean
  onlyDates?: string[]             // when set, delivers only on these dates (using that weekday's qty)
  notes?: string
}

export interface PlanCustomer {
  id: string; name: string; active?: boolean
  pricing?: Record<string, number>; slicing?: Record<string, string>
  fuelSurchargeDefault?: boolean; ccSurchargeDefault?: boolean
}
export interface PlanProduct { id: string; name: string; category?: string }
export interface PlanItem { productId: string; productName: string; category: string; quantity: number; unitPrice: number; slicing: string }
export interface ExistingOrder {
  id: string; customerId: string; customerName?: string; deliveryDate: string; status?: string
  items?: { productId: string; quantity: number; unitPrice?: number; slicing?: string }[]
  source?: string; standingSig?: string; freshbooksInvoiceId?: unknown
}

export interface PlanOrder {
  customerId: string; customerName: string; deliveryDate: string
  items: PlanItem[]; totalAmount: number; sig: string; zeroPriced: string[]
  fuelSurcharge: number; ccSurchargePercent: number | null
}
export interface Plan {
  create: PlanOrder[]
  update: { id: string; order: PlanOrder }[]
  cancel: { id: string; customerName: string; deliveryDate: string }[]
  skipped: { customerName: string; deliveryDate: string; reason: string }[]
  unchanged: number
}

export function itemQtyOn(item: StandingItem, date: string): number {
  if (item.paused) return 0
  if (item.startDate && date < item.startDate) return 0
  if (item.endDate && date > item.endDate) return 0
  if (item.onlyDates && item.onlyDates.length && !item.onlyDates.includes(date)) return 0
  return Number(item.qty?.[String(getDay(parseISO(date)))]) || 0
}

const sigOf = (lines: { productId: string; quantity: number; unitPrice?: number; slicing?: string }[]): string =>
  JSON.stringify(lines.map(l => [l.productId, l.quantity, l.slicing || '', Math.round((l.unitPrice || 0) * 100)]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
export const signatureOfOrder = (o: { items?: { productId: string; quantity: number; unitPrice?: number; slicing?: string }[] }) => sigOf(o.items || [])

/** The order a customer should have on a date, or null when no standing item applies. */
export function buildOrderFor(
  items: StandingItem[], customer: PlanCustomer, products: Record<string, PlanProduct>, date: string,
): PlanOrder | null {
  const lines: PlanItem[] = []
  const zeroPriced: string[] = []
  for (const it of items) {
    const quantity = itemQtyOn(it, date)
    if (quantity <= 0) continue
    const p = products[it.productId]
    const unitPrice = customer.pricing?.[it.productId] || 0
    const name = p?.name || it.productName
    if (!unitPrice) zeroPriced.push(name)
    lines.push({
      productId: it.productId, productName: name, category: p?.category || '',
      quantity, unitPrice, slicing: it.slicing ?? customer.slicing?.[it.productId] ?? '',
    })
  }
  if (!lines.length) return null
  const subtotal = lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0)
  const fuel = customer.fuelSurchargeDefault ? FUEL_SURCHARGE : 0
  const cc = customer.ccSurchargeDefault ? subtotal * (CC_PERCENT / 100) : 0
  return {
    customerId: customer.id, customerName: customer.name, deliveryDate: date,
    items: lines, totalAmount: subtotal + fuel + cc, sig: sigOf(lines), zeroPriced,
    fuelSurcharge: fuel, ccSurchargePercent: customer.ccSurchargeDefault ? CC_PERCENT : null,
  }
}

export function planStandingOrders(args: {
  items: StandingItem[]
  customers: PlanCustomer[]
  products: Record<string, PlanProduct>
  existing: ExistingOrder[]
  dates: string[]
  canCreate: (date: string) => boolean
}): Plan {
  const plan: Plan = { create: [], update: [], cancel: [], skipped: [], unchanged: 0 }
  const customers = new Map(args.customers.map(c => [c.id, c]))
  const byCustomer = new Map<string, StandingItem[]>()
  args.items.forEach(i => byCustomer.set(i.customerId, [...(byCustomer.get(i.customerId) || []), i]))

  for (const [customerId, items] of byCustomer) {
    const c = customers.get(customerId)
    for (const date of args.dates) {
      const name = c?.name || items[0].customerName
      const desired = c ? buildOrderFor(items, c, args.products, date) : null
      const ex = args.existing.filter(o => o.customerId === customerId && o.deliveryDate === date)
      const live = ex.filter(o => o.status !== 'cancelled')
      const skip = (reason: string) => plan.skipped.push({ customerName: name, deliveryDate: date, reason })

      if (!c) { if (items.some(i => itemQtyOn(i, date) > 0)) skip('customer not found'); continue }
      if (c.active === false) { if (desired) skip('customer is inactive'); continue }

      if (live.length) {
        if (live.some(o => o.source !== 'standing')) { if (desired) skip('an order was already entered for this date'); continue }
        const o = live[0]
        const untouched = !!o.standingSig && o.standingSig === signatureOfOrder(o)
        const changes = !desired || desired.sig !== o.standingSig
        if (!changes) { plan.unchanged++; continue }
        if (o.freshbooksInvoiceId) { skip('already invoiced, change it by hand'); continue }
        if (!untouched) { skip('edited by hand, left as is'); continue }
        if (!desired) plan.cancel.push({ id: o.id, customerName: name, deliveryDate: date })
        else plan.update.push({ id: o.id, order: desired })
        continue
      }
      if (!desired) continue
      if (ex.length) { skip('a cancelled order exists for this date'); continue }
      if (!args.canCreate(date)) continue
      plan.create.push(desired)
    }
  }
  const byKey = (a: { customerName: string; deliveryDate: string }, b: { customerName: string; deliveryDate: string }) =>
    a.deliveryDate.localeCompare(b.deliveryDate) || a.customerName.localeCompare(b.customerName)
  plan.create.sort(byKey); plan.skipped.sort(byKey)
  return plan
}

/** Fields written onto an auto-created order, on top of the usual order fields. */
export function orderDocFor(o: PlanOrder) {
  return {
    customerId: o.customerId, customerName: o.customerName, deliveryDate: o.deliveryDate,
    items: o.items, status: 'confirmed', isRecurring: false, notes: 'Standing order',
    createdBy: 'standing-orders', totalAmount: o.totalAmount,
    fuelSurcharge: o.fuelSurcharge, ccSurchargePercent: o.ccSurchargePercent,
    source: 'standing', standingSig: o.sig,
  }
}
