// Browser (client SDK) side of Standing Orders: saving the standing items and applying a week of orders by hand.
import { collection, doc, getDocs, query, setDoc, deleteDoc, updateDoc, where } from 'firebase/firestore'
import { db } from './firebase'
import { ordersService } from './db'
import { ExistingOrder, Plan, StandingItem, orderDocFor } from './standingOrders'

const COL = 'standingOrders'

export const standingDb = {
  async getAll(): Promise<StandingItem[]> {
    const snap = await getDocs(collection(db, COL))
    return snap.docs.map(d => ({ ...(d.data() as Omit<StandingItem, 'id'>), id: d.id }))
  },
  async save(item: StandingItem): Promise<void> {
    const { id, ...rest } = item
    const clean = JSON.parse(JSON.stringify(rest, (_k, v) => (v === undefined ? null : v)))
    await setDoc(doc(db, COL, id), { ...clean, updatedAt: new Date().toISOString() })
  },
  async remove(id: string): Promise<void> {
    await deleteDoc(doc(db, COL, id))
  },
  newId(): string {
    return doc(collection(db, COL)).id
  },
  async ordersFor(dates: string[]): Promise<ExistingOrder[]> {
    const snap = await getDocs(query(collection(db, 'orders'), where('deliveryDate', 'in', dates)))
    return snap.docs.map(d => ({ id: d.id, ...(d.data() as object) } as ExistingOrder))
  },
  /** Carries out a plan with the browser's own sign-in. Returns how many orders were created, updated and cancelled. */
  async apply(plan: Plan): Promise<{ created: number; updated: number; cancelled: number }> {
    for (const o of plan.create) await ordersService.create(orderDocFor(o) as any)
    for (const u of plan.update) await updateDoc(doc(db, 'orders', u.id), { items: u.order.items, totalAmount: u.order.totalAmount, standingSig: u.order.sig })
    for (const c of plan.cancel) await ordersService.cancel(c.id)
    return { created: plan.create.length, updated: plan.update.length, cancelled: plan.cancel.length }
  },
}
