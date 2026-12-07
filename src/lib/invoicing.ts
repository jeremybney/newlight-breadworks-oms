// When FreshBooks invoices are created, and what goes on them.
// Rule: an order is invoiced at 12:00 AM (Eastern) on the day before its delivery date. Monday deliveries are invoiced
// at 12:00 AM Saturday, together with Sunday's, because Saturday production covers both. An order entered after that
// moment is invoiced right away. A nightly job (netlify/functions/invoice-orders.ts) invoices everything that is due.
import { addDays, format, getDay, parseISO } from 'date-fns'

export const FUEL_SURCHARGE_DEFAULT = 4
export const CC_PERCENT_DEFAULT = 3

/** Today's date in New York, YYYY-MM-DD. */
export function todayET(d: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

/** The date (Eastern) at whose 12:00 AM the order's invoice becomes due. */
export function invoiceDueDate(deliveryDate: string): string {
  const monday = getDay(parseISO(deliveryDate)) === 1
  return format(addDays(parseISO(deliveryDate), monday ? -2 : -1), 'yyyy-MM-dd')
}

export function isInvoiceDue(deliveryDate: string, today: string = todayET()): boolean {
  return today >= invoiceDueDate(deliveryDate)
}

export interface InvoiceOrderLike {
  id: string
  customerId: string
  customerName: string
  deliveryDate: string
  items: { productName: string; quantity: number; unitPrice: number; slicing?: string }[]
  fuelSurcharge?: number | null          // dollars, saved on the order when it was entered
  ccSurchargePercent?: number | null     // percent, saved on the order when it was entered
}
export interface InvoiceCustomerLike { email?: string; fuelSurchargeDefault?: boolean; ccSurchargeDefault?: boolean }

/** The body the FreshBooks invoice route expects. Older orders (no saved surcharge fields) use the customer's defaults. */
export function invoiceBodyForOrder(o: InvoiceOrderLike, c: InvoiceCustomerLike | undefined) {
  const items = o.items.map(i => ({ name: i.productName, quantity: i.quantity, unitPrice: i.unitPrice, slicing: i.slicing || '' }))
  const fuel = o.fuelSurcharge !== undefined ? (o.fuelSurcharge || 0) : (c?.fuelSurchargeDefault ? FUEL_SURCHARGE_DEFAULT : 0)
  if (fuel > 0) items.push({ name: 'Fuel Surcharge', quantity: 1, unitPrice: fuel, slicing: '' })
  const cc = o.ccSurchargePercent !== undefined ? (o.ccSurchargePercent || undefined) : (c?.ccSurchargeDefault ? CC_PERCENT_DEFAULT : undefined)
  return {
    orderId: o.id, deliveryDate: o.deliveryDate, customerId: o.customerId, customerName: o.customerName,
    customerEmail: c?.email || '', ccSurchargePercent: cc, items,
  }
}
