// Predicts how many boxes an order will fill, so the Stickers page can print one label per box.
// Each product has "units per box". An order's boxes = the sum of (quantity / units per box), rounded up, at least 1.
// The starting numbers below were fitted to counted packing checklists (Feb-Mar and Nov-Dec 2026); the Stickers page lets you edit them.
import { OrderItem } from '@/types'

export const FALLBACK_UNITS_PER_BOX = 36.55   // used for a product that has no number of its own
const ROUND_OFFSET = 0.05                      // the fit was made on (boxes - 0.5), so this nudges the rounding

export const DEFAULT_UNITS_PER_BOX: Record<string, number> = {
  "2.5\" Milk Bread Slider": 340.18,
  "24\" Italian Baguette (De": 36.55,
  "24\" Sourdough Baguette": 21.24,
  "4\" Ciabatta": 56.87,
  "4\" Milk Burger Bun": 45.02,
  "5\" Milk Burger Buns": 88.87,
  "5\" Milk Burger Buns (See": 70.1,
  "6\" Ciabatta": 17.84,
  "Brioche Pullman (Large)": 5.23,
  "Challah Burger Bun": 60.0,
  "Ciabatta": 69.38,
  "Croissant": 187.52,
  "Hamburger Bun": 65.03,
  "Hamburger Bun (Sesame Se": 67.33,
  "Italian Burger Bun": 58.24,
  "Jumbo Pretzel Loop (Salt": 17.65,
  "Large Batard": 8.05,
  "Large Pretzel Loop (Unsa": 36.36,
  "Large Rye Sandwich": 30.1,
  "Large Sourdough Boule (O": 12.48,
  "Large Sourdough Boule (S": 13.67,
  "Light Rye Sandwich": 22.01,
  "Milk Bread (Large)": 6.24,
  "Milk Bun Twist (Seeded)": 75.94,
  "Multigrain (Large)": 5.03,
  "Multigrain Batard": 88.24,
  "Parker House Roll": 319.51,
  "Plain Croissant": 9.36,
  "Pretzel Burger Bun": 33.35,
  "Semolina": 37.43,
  "Semolina Hoagie": 38.07,
  "Semolina Mini Baguette": 334.91,
  "Sourdough Batard": 11.81,
  "Sourdough Pullman (Large": 5.34,
  "White Pullman": 19.02
}

/** The name a product is looked up by: slicing words removed, "Milk Bread Large" read as "Milk Bread (Large)", cut to 24 characters. */
export function productKey(name: string): string {
  return name
    .replace(/\((TH |Thick )?Sliced\)/g, '')
    .replace(/Milk Bread Large/g, 'Milk Bread (Large)')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24)
}

/** FreshDirect orders by the case: 12 units a case, 24 for pretzels. Each product rounds up to whole cases. */
export function isFreshDirect(customerName: string): boolean { return /fresh\s*direct/i.test(customerName) }
export function unitsPerCase(productName: string): number { return /pretzel/i.test(productName) ? 24 : 12 }

/** Farmers markets and Fini are packed by location, so they get one label unless someone changes the count. */
export function isSingleLabelCustomer(customerName: string): boolean { return /westhampton|farmers?\s*market|fini/i.test(customerName) }

export type BoxMethod = 'model' | 'cases' | 'single'

export function predictBoxes(
  customerName: string,
  items: Pick<OrderItem, 'productName' | 'quantity'>[],
  table: Record<string, number> = DEFAULT_UNITS_PER_BOX,
): { boxes: number; method: BoxMethod } {
  if (isSingleLabelCustomer(customerName)) return { boxes: 1, method: 'single' }
  if (isFreshDirect(customerName)) {
    const cases = items.reduce((s, i) => s + (i.quantity > 0 ? Math.ceil(i.quantity / unitsPerCase(i.productName)) : 0), 0)
    return { boxes: Math.max(1, cases), method: 'cases' }
  }
  let v = 0
  for (const i of items) {
    const per = table[productKey(i.productName)]
    v += (i.quantity || 0) / (per && per > 0 ? per : FALLBACK_UNITS_PER_BOX)
  }
  return { boxes: Math.max(1, Math.ceil(v - ROUND_OFFSET)), method: 'model' }
}

/**
 * The labels for one order. The first labels carry the items (at most `maxItems` per label); if the order has more boxes than that,
 * the rest are box-only labels. Every label of a multi-box order says "Box n of total".
 */
export function labelPlan<T>(items: T[], boxes: number, maxItems: number): { items: T[]; boxNumber: number; total: number }[] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += maxItems) chunks.push(items.slice(i, i + maxItems))
  if (chunks.length === 0) chunks.push([])
  const total = Math.max(chunks.length, Math.max(1, Math.round(boxes)))
  return Array.from({ length: total }, (_, i) => ({ items: i < chunks.length ? chunks[i] : [], boxNumber: i + 1, total }))
}
