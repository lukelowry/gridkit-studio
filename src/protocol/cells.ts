import type { Id, QueryResult } from 'latkit'

import { type Entity, entityLabel } from './document.js'
import type { DataSection, Summary, TableState } from './messages.js'

interface CellRow {
  readonly id: Id
  readonly entity: Entity
  readonly values: Record<string, unknown>
}
export function cell(page: QueryResult, field: string, row: number): unknown {
  const values = page.fields[field]
  if (!values) return null
  if ('reference' in values) {
    const id = values.ids[row]
    return id === null || id === undefined ? null : { table: values.reference, id }
  }
  const value = values[row]
  return typeof value === 'number' && !Number.isFinite(value) ? null : (value ?? null)
}
export function rowsOf(page: QueryResult): CellRow[] {
  return page.ids.map((id, row) => ({
    id,
    entity: { table: page.table, id },
    values: Object.fromEntries(
      Object.keys(page.fields).map((name) => [name, cell(page, name, row)]),
    ),
  }))
}
const COLUMNS = 12
type Tables = Pick<Summary, 'definition' | 'counts'>
type Columns = Pick<Summary, 'definition' | 'identities'>

export function dataTypes(summary: Tables, section: DataSection = 'model') {
  return summary.definition.tables.filter(
    ({ name, fields }) =>
      summary.counts[name] &&
      (section === 'model' || fields.some((f) => f.name.startsWith('state.'))),
  )
}

export function tableFields(
  { definition, identities }: Columns,
  table: string,
  section: DataSection = 'model',
): string[] {
  const fields = definition.tables.find((item) => item.name === table)?.fields ?? []
  const names = fields.filter(
    (field) =>
      field.kind !== 'sampled' &&
      field.name !== identities[table] &&
      !field.name.startsWith('@studio.') &&
      field.name.startsWith('state.') === (section === 'state'),
  )
  // Put connections first, keeping the model's order within each group.
  const group = (field: (typeof names)[number]) =>
    field.name === 'name'
      ? 0
      : field.kind === 'reference'
        ? 1
        : field.name.startsWith('params.')
          ? 2
          : 3
  if (section === 'model') names.sort((a, b) => group(a) - group(b))
  return names.map((field) => field.name)
}

export function shownType(summary: Tables, table?: TableState): string | undefined {
  const choices = dataTypes(summary, table?.section)
  return choices.find((t) => t.name === table?.type)?.name ?? choices[0]?.name
}

export const columnKey = (table: TableState | undefined, type: string) =>
  (table?.section ?? 'model') + ':' + type

export function shownColumns(
  summary: Columns,
  table: TableState | undefined,
  type: string,
): string[] {
  const fields = tableFields(summary, type, table?.section)
  const chosen = table?.columns?.[columnKey(table, type)]
  const kept = chosen?.filter((field) => fields.includes(field))
  return kept && (kept.length || !chosen?.length) ? kept : fields.slice(0, COLUMNS)
}

/** A filter or sort belongs to a single table. Column choices survive switching tables. */
export function changedTable(
  summary: (Tables & Columns) | undefined,
  table: TableState,
  change: Partial<TableState>,
): TableState {
  const current = summary ? shownType(summary, table) : table.type
  const next = { ...table, ...change }
  if (summary && next.section === 'state' && !dataTypes(summary, 'state').length)
    next.section = 'model'
  const type = summary ? shownType(summary, next) : next.type
  if (next.type && type !== next.type) next.type = type
  if (type !== current || (next.section ?? 'model') !== (table.section ?? 'model')) {
    next.order = change.order
    next.equal = change.equal
  }
  if (summary && type && (next.order || next.equal)) {
    const columns = shownColumns(summary, next, type)
    for (const key of ['order', 'equal'] as const)
      if (next[key] && !columns.includes(next[key].field)) delete next[key]
  }
  return Object.fromEntries(
    Object.entries(next).filter(([, value]) => value !== undefined && value !== ''),
  )
}

/** A cell's text. A whole number is written out, since a count or a number that names something
 *  must read exactly. Any other number shows six significant digits. */
export function cellText(value: unknown): string {
  return typeof value === 'number'
    ? String(Number.isInteger(value) ? value : Number(value.toPrecision(6)))
    : display(value, { native: true })
}

/** What the Data panel says in place of rows, or nothing: while it has rows, is reading them, or
 *  could not read them, which a notification says. `answered` is whether its last page arrived. */
export function emptyText(panel: {
  readonly open: boolean
  readonly read: boolean
  readonly unreadable: boolean
  readonly rows: number
  readonly loading: boolean
  readonly answered: boolean
  readonly filtered: boolean
}): string {
  if (!panel.open) return 'Open a GridKit case.'
  if (!panel.read) return panel.unreadable ? '' : 'Loading case…'
  if (panel.rows || panel.loading || !panel.answered) return ''
  return panel.filtered ? 'No elements match the filter.' : 'This case has no elements.'
}

/** `widths` grown to hold each of `measured`, so a column never narrows as other rows scroll into
 *  view. The same record when nothing grew. */
export function grown(
  widths: Readonly<Record<string, number>>,
  measured: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> {
  const wider = Object.entries(measured).filter(([key, width]) => width > (widths[key] ?? 0))
  return wider.length ? { ...widths, ...Object.fromEntries(wider) } : widths
}

export function display(value: unknown, { native: short = false } = {}): string {
  if (value && typeof value === 'object' && 'table' in value && 'id' in value)
    return short ? String(value.id) : entityLabel(value as Entity)
  return value === null || value === undefined
    ? '—'
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value)
}
