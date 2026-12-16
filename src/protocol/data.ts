import type { Id, QueryResult } from 'latkit'

import type { Field } from './document.js'
import type { Entity } from './document.js'

/** A time range in seconds, start first. */
export type TimeRange = readonly [number, number]
/** A value range, lowest first. */
export type ValueRange = readonly [number, number]

export const isRange = (range: unknown): range is [number, number] =>
  Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) && range[0] < range[1]

export interface FieldSelection {
  /** The receiver already has this table. Send only the requested additional columns. */
  readonly extend?: boolean
  readonly table: string
  readonly fields: readonly string[]
}

export interface CaseRowsCursor {
  readonly table: number
  readonly offset: number
  /** Suggested row count for the next page, based on the previous page's encoded size. */
  readonly count?: number
}

export interface CaseRowsPage {
  readonly key: string
  readonly bytes: Uint8Array
  readonly next?: CaseRowsCursor
}

export interface TableRequest {
  readonly anchor?: Id
  readonly table: string
  readonly fields: readonly string[]
  readonly ids?: readonly Id[]
  readonly offset: number
  readonly limit: number
  readonly search?: string
  readonly equal?: { readonly field: string; readonly value: string | number | boolean }
  readonly order?: { readonly field: string; readonly direction: 'ascending' | 'descending' }
}

/** A page of a table's rows from `offset`. A page requested around an `anchor` row starts a little
 *  before it, and reports whether the filters keep that row. */
export type TablePage = QueryResult & { readonly offset: number; readonly anchored?: boolean }

export interface RecordedField {
  readonly table: string
  readonly field: string
  readonly ids: readonly Id[]
  readonly domain?: ValueRange
}

export interface RecordingRequest extends Field {
  readonly results: string
  readonly id?: Id
  readonly cursor?: { recording: string; seq: string }
}
export interface TileRequest extends RecordingRequest {
  readonly file: string
}

export interface ExactSampleRequest extends Entity {
  readonly results: string
  readonly field: string
  readonly at: number
}

export interface ExactSample {
  readonly at: number
  readonly value: number | null
}

/** Target size of one page of table rows or frames. */
export const PAGE_BYTES = 4 * 1024 * 1024
