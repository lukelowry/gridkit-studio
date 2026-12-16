import { Data, type Expr, field, type Fields, type Id, Patch, type Query } from 'latkit'

import {
  type CaseRowsCursor,
  type CaseRowsPage,
  type FieldSelection,
  PAGE_BYTES,
  type TablePage,
  type TableRequest,
} from '../protocol/data.js'
import { LABEL } from '../protocol/document.js'
import type { CaseColumns } from './document.js'
import { Turns } from './turns.js'

/** Rows loaded per turn for a Case panel query. */
const ROWS_PER_STEP = 4096

/** The fraction of a page rows are sized to fill, leaving room for slightly larger rows. */
const FILL = 0.9

/** Writes up to `count` rows as one page, retrying with the count the measured size suggests
 *  when it exceeds PAGE_BYTES. At least one row always goes. */
async function paged(
  rows: number,
  count: number,
  write: (count: number) => Uint8Array,
  turns: Turns,
): Promise<{ bytes: Uint8Array; count: number }> {
  for (count = Math.min(rows, count); ;) {
    const bytes = write(count)
    turns.signal.throwIfAborted()
    if (bytes.byteLength <= PAGE_BYTES || count <= 1) return { bytes, count }
    const fits = Math.floor((FILL * count * PAGE_BYTES) / bytes.byteLength)
    count = Math.max(1, Math.min(count - 1, fits))
    await turns.step()
  }
}

/** Visit reference targets before their dependents, regardless of request order. */
function included(document: CaseColumns, selection: readonly FieldSelection[]) {
  const requested = new Map(selection.map((item) => [item.table, item]))
  if (requested.size !== selection.length) throw new Error('Repeated table in projection.')
  const ordered: FieldSelection[] = []
  const seen = new Set<string>()
  function visit(table: string) {
    if (seen.has(table)) return
    seen.add(table)
    const definition = document.definition.tables.find((item) => item.name === table)
    if (!definition || !document.tables.has(table)) throw new Error(`Unknown table: ${table}`)
    const { fields, extend } = requested.get(table) ?? { fields: [] }
    for (const name of fields) {
      const field = definition.fields.find((item) => item.name === name)
      if (!field) throw new Error(`Unknown field “${name}” on ${table}.`)
      if (field.kind === 'sampled') throw new Error('Sampled fields belong to results.')
      if (field.target) visit(field.target)
    }
    if (!extend || fields.length) ordered.push({ table, fields: [...new Set(fields)], extend })
  }
  for (const { table } of selection) visit(table)
  return ordered
}

export async function caseRowsPage(
  document: CaseColumns,
  selection: readonly FieldSelection[],
  cursor: CaseRowsCursor | undefined,
  signal: AbortSignal,
): Promise<CaseRowsPage> {
  signal.throwIfAborted()
  const tables = included(document, selection)
  const { table: index, offset, count: suggested } = cursor ?? { table: 0, offset: 0 }
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= Math.max(1, tables.length) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (suggested !== undefined && (!Number.isSafeInteger(suggested) || suggested < 1))
  )
    throw new Error('Invalid rows cursor.')
  const key = document.key
  if (!tables.length) return { key, bytes: new Patch('case').toBytes() }
  const { table: name, fields, extend } = tables[index]!
  const table = document.tables.get(name)!
  if (offset > 0 && offset >= table.ids.length) throw new Error('Rows cursor exceeds its table.')
  const remaining = table.ids.length - offset
  // The common numeric projection fits in one message per table. Bound speculative
  // reads of variable-sized fields and use the measured byte size for subsequent pages.
  const definition = document.definition.tables.find((item) => item.name === name)!
  const variable = definition.fields.some(
    (f) => fields.includes(f.name) && ['json', 'path', 'text'].includes(f.kind),
  )
  const limit = variable ? 16384 : 100000
  const { bytes, count } = await paged(
    remaining,
    Math.min(suggested ?? limit, 100000),
    (count) => {
      const values: Record<string, Fields[string]> = {}
      for (const field of fields) values[field] = table.read(field, offset, count)
      const patch = new Patch('case')
      const ids = table.ids.slice(offset, offset + count)
      return extend || offset > 0
        ? patch.set(name, ids, values).toBytes()
        : patch.replace(name, ids, values).toBytes()
    },
    new Turns(signal),
  )
  if (count < remaining) {
    const nextCount = Math.max(
      1,
      Math.min(count * 2, Math.floor((count * FILL * PAGE_BYTES) / bytes.byteLength)),
    )
    return { key, bytes, next: { table: index, offset: offset + count, count: nextCount } }
  }
  return index + 1 < tables.length
    ? { key, bytes, next: { table: index + 1, offset: 0 } }
    : { key, bytes }
}

/** Orders texts as a reader expects: letters without regard to case, and digits by their value, so
 *  `Bus 9` comes before `Bus 10`. */
const TEXTS = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

function pageOffset(request: TableRequest, at: number | undefined) {
  return at !== undefined && at >= 0
    ? Math.max(0, at - Math.min(10, request.limit - 1))
    : request.offset
}

/** A revision's query dataset, released with its cache entry. */
export class CaseQueries {
  readonly data = new Data('case-query')
  /** Per table, the fields already loaded into `data`. */
  readonly #loaded = new Map<string, Set<string>>()
  /** Each table's ids ordered by a text field, by table, field and direction. */
  readonly #orders = new Map<string, Id[]>()
  #destroyed = false

  constructor(private readonly document: CaseColumns) {}

  #install(name: string) {
    let loaded = this.#loaded.get(name)
    if (!loaded) {
      const table = this.document.tables.get(name)
      if (!table) throw new Error(`Unknown table: ${name}`)
      this.data.replace(name, table.ids)
      this.#loaded.set(name, (loaded = new Set()))
    }
    return loaded
  }

  async #ensure(tableName: string, fields: readonly string[], signal: AbortSignal): Promise<void> {
    const table = this.document.tables.get(tableName)
    const loaded = this.#install(tableName)
    const definition = this.document.definition.tables.find((item) => item.name === tableName)
    if (!table || !definition) throw new Error(`Unknown table: ${tableName}`)
    const missing = [...new Set(fields)].filter((name) => !loaded.has(name))
    for (const name of missing) {
      const field = definition.fields.find((item) => item.name === name)
      if (!field || field.kind === 'sampled')
        throw new Error(`Field “${name}” on ${tableName} is not static.`)
      if (field.target) this.#install(field.target)
    }
    if (!missing.length) return
    const turns = new Turns(signal)
    if (!table.ids.length) {
      signal.throwIfAborted()
      if (this.#destroyed) throw new Error('The query revision was released.')
      this.data.set(
        tableName,
        [],
        Object.fromEntries(missing.map((name) => [name, table.read(name, 0, 0)])),
      )
    }
    for (let offset = 0; offset < table.ids.length; offset += ROWS_PER_STEP) {
      await turns.step()
      if (this.#destroyed) throw new Error('The query revision was released.')
      const count = Math.min(ROWS_PER_STEP, table.ids.length - offset)
      const values: Record<string, Fields[string]> = {}
      for (const name of missing) values[name] = table.read(name, offset, count)
      this.data.set(tableName, table.ids.slice(offset, offset + count), values)
    }
    signal.throwIfAborted()
    for (const name of missing) loaded.add(name)
  }

  /** The ids of `tableName` ordered by text field `field`. latkit's queries sort by numbers alone,
   *  so text is ordered here and given to them as the rows to read. As in a query's own sort, rows
   *  without a text come last in either direction and equal rows keep their order. */
  #ordered(tableName: string, { field, direction }: NonNullable<TableRequest['order']>): Id[] {
    const key = JSON.stringify([tableName, field, direction])
    let ids = this.#orders.get(key)
    if (!ids) {
      const table = this.document.tables.get(tableName)!
      const texts = table.read(field, 0, table.ids.length) as ArrayLike<unknown>
      const text = (place: number) => {
        const value = texts[place]
        return typeof value === 'string' && value !== '' ? value : undefined
      }
      const sign = direction === 'ascending' ? 1 : -1
      const places = Uint32Array.from(table.ids, (_, place) => place).sort((a, b) => {
        const [first, second] = [text(a), text(b)]
        if (first === undefined || second === undefined)
          return first === second ? a - b : first === undefined ? 1 : -1
        return sign * TEXTS.compare(first, second) || a - b
      })
      this.#orders.set(key, (ids = Array.from(places, (place) => table.ids[place]!)))
    }
    return ids
  }

  async page(request: TableRequest, signal: AbortSignal): Promise<TablePage> {
    if (
      !Number.isSafeInteger(request.offset) ||
      request.offset < 0 ||
      !Number.isSafeInteger(request.limit) ||
      request.limit < 1
    ) {
      throw new Error('Invalid table page.')
    }
    const definition = this.document.definition.tables.find((item) => item.name === request.table)
    if (!definition) throw new Error(`Unknown table: ${request.table}`)
    signal.throwIfAborted()
    if (this.#destroyed) throw new Error('The query revision was released.')
    // The ordinary Case grid is already in file order. Slice only the visible cells.
    if (!request.ids && !request.order && !request.search && !request.equal) {
      const table = this.document.tables.get(request.table)!
      const at = request.anchor === undefined ? undefined : table.rowOf(request.anchor)
      const offset = pageOffset(request, at)
      const total = table.ids.length
      const count = Math.max(0, Math.min(request.limit, total - offset))
      const fields: TablePage['fields'] = {}
      for (const name of request.fields) {
        const spec = definition.fields.find((field) => field.name === name)
        if (!spec || spec.kind === 'sampled')
          throw new Error(`Field “${name}” on ${request.table} is not static.`)
        const values = table.read(name, Math.min(offset, total), count)
        if ('ids' in values) {
          const ids =
            'count' in values.ids
              ? Array.from({ length: values.ids.count }, (_, i) => i)
              : [...values.ids]
          fields[name] = { reference: values.reference, ids }
        } else {
          // QueryResult types its geometry arrays as mutable. Case reads own these slices.
          fields[name] =
            values instanceof Float64Array ? values : ([...values] as TablePage['fields'][string])
        }
      }
      return {
        table: request.table,
        ids: table.ids.slice(offset, offset + count),
        total,
        fields,
        offset,
        ...(at !== undefined && { anchored: at >= 0 }),
      }
    }
    await this.#ensure(
      request.table,
      [
        ...request.fields,
        ...(request.search ? [definition.labelField, LABEL] : []),
        ...(request.equal ? [request.equal.field] : []),
        ...(request.order ? [request.order.field] : []),
      ],
      signal,
    )
    signal.throwIfAborted()
    if (this.#destroyed) throw new Error('The query revision was released.')
    let filter: Expr | undefined
    if (request.search) {
      filter = field(definition.labelField)
        .contains(request.search)
        .or(field(LABEL).contains(request.search))
    }
    if (request.equal) {
      const { field: name, value } = request.equal
      const equal =
        typeof value === 'string'
          ? field(name).is(value)
          : field(name).eq(typeof value === 'boolean' ? Number(value) : value)
      filter = filter ? filter.and(equal) : equal
    }
    const { order } = request
    const byText =
      order && definition.fields.find((item) => item.name === order.field)?.kind === 'text'
        ? this.#ordered(request.table, order)
        : undefined
    const asked = byText && request.ids && new Set(request.ids)
    const kept: Query = {
      of: request.table,
      ...(byText
        ? { ids: asked ? byText.filter((id) => asked.has(id)) : byText }
        : request.ids
          ? { ids: [...request.ids] }
          : {}),
      ...(filter ? { filter } : {}),
      ...(order && !byText ? { sort: [[field(order.field), order.direction]] } : {}),
    }
    // An anchored page shows its anchor a few rows down. When the anchor is filtered out, the
    // requested offset is used and `anchored` is false.
    const at =
      request.anchor === undefined
        ? undefined
        : this.data.query({ ...kept, select: {} }).ids.indexOf(request.anchor)
    const offset = pageOffset(request, at)
    const result = this.data.query({
      ...kept,
      offset,
      limit: request.limit,
      select: Object.fromEntries(request.fields.map((name) => [name, field(name)])),
    })
    signal.throwIfAborted()
    return { ...result, offset, ...(at !== undefined && { anchored: at >= 0 }) }
  }

  destroy(): void {
    this.#destroyed = true
    this.#loaded.clear()
    this.#orders.clear()
    this.data.destroy()
  }
}
