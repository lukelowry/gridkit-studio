import { sha256 } from '../../platform/crypto.js'
import type { FieldDefinition } from '../../protocol/document.js'
import { Case, type DerivedColumn } from '../case.js'
import { components } from './definition.js'
import { validateVersion } from './parse.js'
import { partition } from './partition.js'
import { object, type ResolvedStudy } from './solver-file.js'

type Derived = Case['derived']

/** Share the parsed columns. Each solver contributes only its own extra fields. */
export async function overlay(
  base: Case,
  study: ResolvedStudy,
  read: (uri: string) => Promise<Uint8Array>,
) {
  const derived: Derived = new Map()
  const fields = new Map<string, FieldDefinition[]>()
  const hashes = [base.version, study.text]
  const errors: string[] = []
  function add(
    type: string,
    name: string,
    kind: FieldDefinition['kind'],
    reader: DerivedColumn,
    extras: Partial<FieldDefinition> = {},
  ) {
    if (!fields.has(type)) {
      fields.set(type, [])
      derived.set(type, new Map())
    }
    if (base.table(type).fields.has(name)) throw Error('Reserved field ' + name)
    fields.get(type)!.push({ name, kind, label: name, ...extras })
    derived.get(type)!.set(name, reader)
  }
  const buses = base.table('Bus')
  const numbers = Array.from(buses.records, (_, i) => Number(base.native(buses, i)))
  async function load(key: string, apply: (value: unknown) => void) {
    const path = study.inputs[key]
    if (!path) return
    try {
      const bytes = await read(path)
      hashes.push(await sha256(bytes))
      apply(JSON.parse(new TextDecoder().decode(bytes)))
    } catch (error) {
      errors.push(key + ' ' + String(error))
    }
  }
  await load('state_file', (input) => {
    const state = object(input)
    if (state.header !== undefined) validateVersion(object(state.header))
    const bus = object(state.buses ?? {})
    const devices = object(state.devices ?? {})
    const vr = new Float64Array(numbers.length).fill(NaN)
    const vi = vr.slice()
    numbers.forEach((n, row) => {
      if (!Object.hasOwn(bus, n)) return
      const { Vr, Vi } = object(bus[n])
      if (
        typeof Vr !== 'number' ||
        typeof Vi !== 'number' ||
        !Number.isFinite(Vr) ||
        !Number.isFinite(Vi)
      )
        throw Error('Invalid voltage for bus ' + n)
      vr[row] = Vr
      vi[row] = Vi
    })
    const columns = new Map<string, Map<string, Float64Array>>()
    for (const model of components) {
      const table = base.tables.get(model.class)
      if (!table || !table.records.length) continue
      const values = new Map<string, Float64Array>()
      columns.set(model.class, values)
      for (let i = 0; i < table.records.length; i++) {
        const id = String(base.native(table, i))
        if (!Object.hasOwn(devices, id)) continue
        for (const [key, v] of Object.entries(object(devices[id]))) {
          if (typeof v !== 'boolean' && (typeof v !== 'number' || !Number.isFinite(v)))
            throw Error('Invalid initial value ' + key + ' for ' + id)
          if (!values.has(key)) values.set(key, new Float64Array(table.records.length).fill(NaN))
          values.get(key)![i] = Number(v)
        }
      }
    }
    for (const [key, values] of [
      ['Vr', vr],
      ['Vi', vi],
    ] as const)
      add('Bus', 'state.' + key, 'number', (o, n) => values.slice(o, o + n), { unit: 'p.u.' })
    for (const [key, fn, unit] of [
      ['Vm', Math.hypot, 'p.u.'],
      ['Va', Math.atan2, 'rad'],
    ] as const)
      add(
        'Bus',
        'state.' + key,
        'number',
        (o, n) => Float64Array.from({ length: n }, (_, i) => fn(vi[o + i]!, vr[o + i]!)),
        { unit },
      )
    for (const [type, values] of columns)
      for (const [key, col] of values)
        add(type, 'state.' + key, 'number', (o, n) => col.slice(o, o + n))
  })
  await load('partition_file', (input) => {
    const { group, shared, labels } = partition(input, numbers)
    if (labels.length > 256) throw Error('At most 256 partition colors are available.')
    add('Bus', 'partition.group', 'number', (o, n) => Float64Array.from(group.subarray(o, o + n)), {
      categories: labels,
    })
    add('Bus', 'partition.name', 'text', (o, n) =>
      Array.from(group.subarray(o, o + n), (i) => labels[i]!),
    )
    for (const kind of ['internal', 'external'])
      add('Bus', 'partition.' + kind, 'boolean', (o, n) =>
        Array.from({ length: n }, (_, i) => shared.has(o + i) === (kind === 'external')),
      )
    labels.forEach((label, index) => {
      if (shared.size && index === labels.length - 1) return
      add(
        'Bus',
        'partition.member.' + index,
        'boolean',
        (o, n) =>
          Array.from(
            { length: n },
            (_, i) => group[o + i] === index || !!shared.get(o + i)?.includes(index),
          ),
        { label: 'Member of ' + label },
      )
    })
  })
  const definition = {
    ...base.definition,
    tables: base.definition.tables.map((t) =>
      fields.has(t.name) ? { ...t, fields: [...t.fields, ...fields.get(t.name)!] } : t,
    ),
  }
  const version = (await sha256(JSON.stringify([hashes, errors]))).slice(0, 32)
  return {
    kase: new Case(
      base.name,
      version,
      base.catalog,
      definition,
      base.tables,
      base.file,
      base.arrays,
      base.members,
      base.found,
      base.repeats,
      derived,
    ),
    warning: errors.join('\n') || undefined,
  }
}
