// Saves the "units per box" table the Stickers page edits, in Firestore at labelConfig/boxSizes.
// Needs a Firestore rule that lets signed-in staff read labelConfig and admins write it (see the instructions that came with this change).
import { doc, getDoc, setDoc } from 'firebase/firestore'
import { db } from './firebase'
import { DEFAULT_UNITS_PER_BOX } from './boxPrediction'

const REF = () => doc(db, 'labelConfig', 'boxSizes')

export const boxSizesDb = {
  /** Starting numbers, with anything saved on top. Falls back to the starting numbers if nothing is saved or it cannot be read. */
  async get(): Promise<Record<string, number>> {
    try {
      const snap = await getDoc(REF())
      const saved = snap.exists() ? ((snap.data() as { unitsPerBox?: Record<string, number> }).unitsPerBox || {}) : {}
      const clean: Record<string, number> = {}
      for (const [k, v] of Object.entries(saved)) if (typeof v === 'number' && v > 0) clean[k] = v
      return { ...DEFAULT_UNITS_PER_BOX, ...clean }
    } catch {
      return { ...DEFAULT_UNITS_PER_BOX }
    }
  },
  async save(table: Record<string, number>): Promise<void> {
    const clean: Record<string, number> = {}
    for (const [k, v] of Object.entries(table)) if (typeof v === 'number' && v > 0) clean[k] = v
    await setDoc(REF(), { unitsPerBox: clean, updatedAt: new Date().toISOString() })
  },
}
