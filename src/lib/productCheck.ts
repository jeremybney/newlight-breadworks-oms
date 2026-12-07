// Production check: finds items on the orders that will NOT make it onto the Shape Sheet (so they are also missing
// from what the bakers shape) and tells you why. Labels, the Production tab and the Shape Sheet are all built from
// the same orders, so any ordered item the Shape Sheet leaves out shows up here by name, with its customers.
//
// Pure logic: used by the Production page banner and by netlify/functions/ops-alerts.ts (the 7 AM email).
import { DOUGH_CATEGORIES } from '../types'

export interface CheckProduct { id: string; name?: string; category?: string; active?: boolean; isSchripps?: boolean }
export interface CheckOrder {
  status?: string
  customerName: string
  items: { productId: string; productName?: string; quantity: number }[]
}

// Ordered but intentionally NOT on the Shape Sheet: David adds these by hand to what he shaped that day.
// (Croissants and pretzels are Schripps items and are flagged as Schripps on the product, so they are not listed here.)
export const OFF_SHEET_OK: RegExp[] = [/sicilian/i, /challah/i]

// Names that are Schripps products. If one of these is NOT flagged as Schripps it will wrongly land on the Shape Sheet.
const SCHRIPPS_LOOKING = /croissant|pretzel/i

export interface CheckIssue {
  kind: 'missing' | 'schripps-flag'
  productId: string
  productName: string
  qty: number
  customers: string[]
  reason: string
}

const VALID_CATEGORIES = new Set<string>(DOUGH_CATEGORIES.map(c => c.id))

export function checkProduction(orders: CheckOrder[], getProduct: (id: string) => CheckProduct | undefined): CheckIssue[] {
  const byId = new Map<string, CheckIssue>()
  for (const o of orders) {
    if (o.status === 'cancelled') continue
    for (const it of o.items || []) {
      if (!(it.quantity > 0)) continue
      const p = getProduct(it.productId)
      const name = p?.name || it.productName || it.productId
      if (OFF_SHEET_OK.some(r => r.test(name))) continue
      if (p?.isSchripps === true) continue   // goes on the Schripps order, not the Shape Sheet

      let issue: Omit<CheckIssue, 'qty' | 'customers' | 'productId' | 'productName'> | null = null
      if (!p) issue = { kind: 'missing', reason: `"${name}" is not in the product list (it may have been removed or renamed). It will not be on the Shape Sheet.` }
      else if (p.active === false) issue = { kind: 'missing', reason: `"${name}" is marked inactive in Products. It will not be on the Shape Sheet.` }
      else if (!p.category || !VALID_CATEGORIES.has(p.category)) issue = { kind: 'missing', reason: `"${name}" has no valid dough category (${p.category || 'blank'}). It will not be on the Shape Sheet.` }
      else if (SCHRIPPS_LOOKING.test(name)) issue = { kind: 'schripps-flag', reason: `"${name}" looks like a Schripps item but is not flagged as Schripps in Products, so it is on the Shape Sheet instead of the Schripps order.` }
      if (!issue) continue

      const key = `${issue.kind}:${it.productId}`
      const cur = byId.get(key) || { ...issue, productId: it.productId, productName: name, qty: 0, customers: [] }
      cur.qty += it.quantity
      if (!cur.customers.includes(o.customerName)) cur.customers.push(o.customerName)
      byId.set(key, cur)
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.productName.localeCompare(b.productName))
}
