import {
  type Drawing,
  type DrawingMetrics,
  fieldDefinition,
  LAYOUT_GAP,
} from '../protocol/document.js'
import type { CaseColumns, CaseTable } from './document.js'

function numbers(table: CaseTable, field: string) {
  return table.read(field, 0, table.ids.length) as Float64Array
}

// Nominal voltages repeat. Sort the levels, not the buses.
function levels(values: Float64Array): DrawingMetrics['voltage'] {
  const counts = new Map<number, number>()
  let count = 0
  for (const value of values) {
    if (!Number.isFinite(value) || value <= 0) continue
    counts.set(value, (counts.get(value) ?? 0) + 1)
    count++
  }
  if (counts.size < 2) return
  const keys = [...counts.keys()].sort((a, b) => a - b)
  function percentile(p: number) {
    let left = count * p
    for (const key of keys) {
      left -= counts.get(key)!
      if (left <= 0) return key
    }
    return keys.at(-1)!
  }
  const low = percentile(0.15)
  const high = percentile(0.99)
  return {
    low: low < high ? low : keys[0]!,
    high: low < high ? high : keys.at(-1)!,
    foreground: Math.max(keys[1]!, percentile(0.95)),
  }
}

// Sample links across the file. Colocated buses do not establish a distance scale.
function separation(
  document: CaseColumns,
  buses: CaseTable,
  x: Float64Array,
  y: Float64Array,
  cos: number,
) {
  const lengths: number[] = []
  for (const edge of document.definition.drawing.edges) {
    if (edge.target !== 'Bus' || !edge.ends) continue
    const lines = document.tables.get(edge.table)
    if (!lines?.ids.length) continue
    const step = Math.ceil(lines.ids.length / 512)
    const end = (field: string, i: number) => {
      const values = lines.read(field, i, 1)
      const id = 'ids' in values && !('count' in values.ids) ? values.ids[0] : null
      return id == null ? -1 : buses.rowOf(id)
    }
    for (let i = 0; i < lines.ids.length; i += step) {
      const a = end(edge.ends[0], i)
      const b = end(edge.ends[1], i)
      if (a < 0 || b < 0) continue
      const length = Math.hypot((x[a]! - x[b]!) * cos, y[a]! - y[b]!)
      if (Number.isFinite(length) && length > 0) lengths.push(length)
    }
  }
  return lengths.sort((a, b) => a - b)[Math.floor(lengths.length / 2)] ?? 0
}

/** Collect geometry once per case, before its columns cross the webview boundary. */
export function drawingOf(document: CaseColumns): Drawing {
  const drawing = document.definition.drawing
  const bus = document.tables.get('Bus')
  const voltage =
    bus &&
    bus.ids.length > 1 &&
    fieldDefinition(document.definition, 'Bus', 'params.kv')?.kind === 'number'
      ? levels(numbers(bus, 'params.kv'))
      : undefined
  let count = 0
  let placed = 0
  let west = Infinity
  let east = -Infinity
  let south = Infinity
  let north = -Infinity
  let positions: [Float64Array, Float64Array] | undefined
  for (const vertex of drawing.vertices) {
    const table = document.tables.get(vertex.table)
    if (!table?.ids.length) continue
    count += table.ids.length
    if (!drawing.geographic) continue
    const x = numbers(table, vertex.position[0])
    const y = numbers(table, vertex.position[1])
    if (table === bus) positions = [x, y]
    for (let i = 0; i < x.length; i++) {
      const lon = x[i]!
      const lat = y[i]!
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue
      placed++
      west = Math.min(west, lon)
      east = Math.max(east, lon)
      south = Math.min(south, lat)
      north = Math.max(north, lat)
    }
  }
  const cos = Math.cos(((north + south) * Math.PI) / 360)
  const extent = placed
    ? Math.hypot((east - west) * cos, north - south)
    : LAYOUT_GAP * Math.sqrt(count)
  const spacing = placed && bus && positions ? separation(document, bus, ...positions, cos) : 0
  return {
    ...drawing,
    metrics: { placed: placed > 0 && placed === count, extent, spacing, voltage },
  }
}
