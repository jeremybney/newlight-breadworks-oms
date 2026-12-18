// Run with: npx tsx tests/boxes/run.ts
import { DEFAULT_UNITS_PER_BOX, FALLBACK_UNITS_PER_BOX, isFreshDirect, isSingleLabelCustomer, labelPlan, predictBoxes, productKey, unitsPerCase } from '../../src/lib/boxPrediction'

let pass = 0, fail = 0
const ok = (name: string, cond: boolean) => { if (cond) pass++; else { fail++; console.log('FAIL:', name) } }
const it = (productName: string, quantity: number) => ({ productName, quantity })

// product names
ok('slicing words removed', productKey('Large Batard (TH Sliced)') === 'Large Batard')
ok('Milk Bread Large read as (Large)', productKey('Milk Bread Large (Thick Sliced)') === 'Milk Bread (Large)')
ok('long names cut to 24', productKey('Large Sourdough Boule (Sliced)').length <= 24)
ok('extra spaces collapsed', productKey('Large   Batard') === 'Large Batard')

// model
ok('large batard 8 a box: 8 is 1 box', predictBoxes('Maman - 57th St', [it('Large Batard', 8)]).boxes === 1)
ok('large batard: 24 is 3 boxes', predictBoxes('Maman - 57th St', [it('Large Batard', 24)]).boxes === 3)
ok('never fewer than 1 box', predictBoxes('Cafe', [it('Large Batard', 1)]).boxes === 1)
ok('empty order is 1 box', predictBoxes('Cafe', []).boxes === 1)
ok('more units never means fewer boxes', predictBoxes('Cafe', [it('Large Batard', 20), it('5" Milk Burger Buns', 96)]).boxes >= predictBoxes('Cafe', [it('Large Batard', 20)]).boxes)
const unknown = predictBoxes('Cafe', [it('Brand New Product', Math.round(FALLBACK_UNITS_PER_BOX * 3))])
ok('unknown product uses the fallback', unknown.boxes >= 3 && unknown.boxes <= 4)
ok('a table of your own is used', predictBoxes('Cafe', [it('Large Batard', 10)], { 'Large Batard': 2 }).boxes === 5)
ok('starting table has Large Batard', DEFAULT_UNITS_PER_BOX['Large Batard'] > 7 && DEFAULT_UNITS_PER_BOX['Large Batard'] < 9)

// FreshDirect: cases of 12, pretzels 24, per product, round up
ok('FreshDirect detected', isFreshDirect('FreshDirect') && isFreshDirect('Fresh Direct'))
ok('12 units is one case', predictBoxes('FreshDirect', [it('Semolina', 12)]).boxes === 1)
ok('13 units is two cases', predictBoxes('FreshDirect', [it('Semolina', 13)]).boxes === 2)
ok('cases add per product', predictBoxes('FreshDirect', [it('Semolina', 12), it('Milk Bread (Large)', 12), it('Multigrain (Large)', 24)]).boxes === 4)
ok('pretzels are 24 a case', unitsPerCase('Large Pretzel Loop (Unsalted)') === 24 && predictBoxes('FreshDirect', [it('Large Pretzel Loop (Unsalted)', 48)]).boxes === 2)
ok('FreshDirect method says cases', predictBoxes('FreshDirect', [it('Semolina', 12)]).method === 'cases')

// farmers markets and Fini
ok('Westhampton is one label', isSingleLabelCustomer('Westhampton Farmers Market') && predictBoxes('Westhampton Farmers Market', [it('Large Batard', 200)]).boxes === 1)
ok('Fini is one label', predictBoxes('Fini Pizza', [it('Plain Croissant', 90)]).method === 'single')
ok('Maman is not single-label', !isSingleLabelCustomer('Maman - Hoboken'))

// label plan
const items = Array.from({ length: 3 }, (_, i) => i)
const one = labelPlan(items, 1, 7)
ok('1 box, 3 items: one label', one.length === 1 && one[0].items.length === 3 && one[0].total === 1)
const three = labelPlan(items, 3, 7)
ok('3 boxes: three labels', three.length === 3 && three.map(p => p.boxNumber).join() === '1,2,3' && three.every(p => p.total === 3))
ok('first label has the items, others are box-only', three[0].items.length === 3 && three[1].items.length === 0 && three[2].items.length === 0)
const many = labelPlan(Array.from({ length: 9 }, (_, i) => i), 1, 7)
ok('9 items need 2 labels even with 1 box', many.length === 2 && many[0].items.length === 7 && many[1].items.length === 2)
const manyBoxes = labelPlan(Array.from({ length: 9 }, (_, i) => i), 4, 7)
ok('9 items, 4 boxes: 2 item labels then 2 box-only', manyBoxes.length === 4 && manyBoxes[2].items.length === 0 && manyBoxes[3].items.length === 0)
ok('no items still prints one label', labelPlan([], 1, 7).length === 1)
ok('bad counts are treated as 1', labelPlan(items, 0, 7).length === 1 && labelPlan(items, -3, 7).length === 1)

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
