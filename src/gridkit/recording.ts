import type { Case, Table } from '../model/case.js'
import { STEP_RECORDS, Turns } from '../model/turns.js'
import { text } from '../platform/bytes.js'
import type { Summary } from '../protocol/messages.js'
import type { Shape } from './definition.js'

/** GridKit's name for output `field` of `table`: its label, which differs from the field name when
 *  the field was renamed to avoid a clash. */
export function outputName(table: Table, field: string): string {
  const plan = table.shape.plan.get(field)
  return plan?.role === 'output' ? plan.definition.label : field
}

/** `name` as GridKit matches it in a `mon` list: case-insensitive for a bus, as BusDataJSONParser
 *  reads it, and exact for a device. */
const monKey = (shape: Shape, name: string) => (shape.kind === 'bus' ? name.toLowerCase() : name)

/** Per type, how many elements list each output. */
export async function recordingOf(
  kase: Case,
  signal = AbortSignal.any([]),
): Promise<Summary['recording']> {
  const work = new Turns(signal)
  const listed: Record<string, Record<string, number>> = {}
  let anything = false
  for (const table of kase.tables.values()) {
    const { shape } = table
    const mons = shape.array === null ? undefined : kase.arrays[shape.array]?.mons
    if (!mons) continue
    /** Per name, how many records list it. A name listed twice in one record counts once. */
    const counts = new Map<string, number>()
    const { records } = table
    for (let row = 0; row < records.length; row++) {
      if ((row & STEP_RECORDS) === 0) await work.step()
      const from = mons[2 * records[row]!]!
      if (from === 0) continue
      const list: unknown = JSON.parse(text(kase.file, from, mons[2 * records[row]! + 1]!))
      if (!Array.isArray(list)) continue
      for (const name of new Set(
        list.filter((name) => typeof name === 'string').map((name) => monKey(shape, name)),
      ))
        counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    anything ||= counts.size > 0
    for (const field of shape.outputs) {
      const count = counts.get(monKey(shape, outputName(table, field)))
      if (count) (listed[shape.type] ??= {})[field] = count
    }
  }
  return { listed, anything }
}
