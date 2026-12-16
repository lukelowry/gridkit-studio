/** Each recorded output contributes one monitor, in file order. */

import type { Id } from 'latkit'

import type { ValueRange } from './data.js'
import {
  type CaseDefinition,
  type Field,
  fieldDefinition,
  fieldLabel,
  sameField,
  tableLabel,
} from './document.js'
import type { Monitor, Results } from './messages.js'

/** Whether `value` is a field: a type and field name. */
export const isField = (value: unknown): value is Field =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as Field).table === 'string' &&
  typeof (value as Field).field === 'string'

/** Keep saved display choices only for recorded elements. */
export function signalsOf(
  results: Pick<Results, 'outputs'> | undefined,
  options: readonly Monitor[] = [],
): Monitor[] {
  return (
    results?.outputs.map(({ table, field, ids }) => {
      const saved = options.find((each) => sameField(each, { table, field }))
      if (!saved) return { table, field }
      return saved.id === undefined || ids.includes(saved.id)
        ? saved
        : monitorWith(saved, undefined, saved.range)
    }) ?? []
  )
}

/** The monitors `shown` names, in list order, or the first monitor when it names none. */
export function shownOf(monitors: readonly Monitor[], shown: readonly Field[]): Monitor[] {
  const found = monitors.filter((monitor) => shown.some((each) => sameField(each, monitor)))
  return found.length || !monitors[0] ? found : [monitors[0]]
}

/** `field` for element `id` (or every element) over `range` (or fitted to its values). */
export const monitorWith = (
  { table, field }: Field,
  id: Id | undefined,
  range: ValueRange | undefined,
): Monitor => ({
  table,
  field,
  ...(id !== undefined && { id }),
  ...(range && { range: [range[0], range[1]] as const }),
})

/** Whether `results` contain the field `monitor` plots. */
export const isRecorded = (results: Pick<Results, 'outputs'> | undefined, monitor: Field) =>
  !!results?.outputs.some((output) => sameField(output, monitor))

/** A monitor's full name (e.g. "Bus 16 Va [rad]") or just its field symbol. */
export function monitorName(
  document: CaseDefinition | undefined,
  { table, field, id }: Monitor,
  form: 'full' | 'field' = 'full',
): string {
  const spec = document && fieldDefinition(document, table, field)
  if (form === 'field') return spec?.label ?? field
  const type = document ? tableLabel(document, table) : table
  const owner = id === undefined ? type : `${type} ${id}`
  return `${owner} ${spec ? fieldLabel(spec) : field}`
}
