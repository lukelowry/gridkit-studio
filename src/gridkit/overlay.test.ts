import { readFile } from 'node:fs/promises'

import { expect, it } from 'vitest'

import { Case } from '../model/case.js'
import { catalog } from './definition.js'
import { overlay } from './overlay.js'
import { partition } from './partition.js'
import { readSolver } from './solver-file.js'

it.each([
  ['IEEE39', [15, 20, 4]],
  ['WECC240', [58, 83, 57, 33, 12]],
] as const)(
  'joins state and partition to %s by identifier without modifying the shared case',
  async (name, expected) => {
    const read = (file: string) => readFile('cases/' + name + '/' + file)
    const text = await readFile('cases/' + name + '/' + name + '.solver.json', 'utf8')
    const study = readSolver(text)
    const model = study.inputs.get('system_model_file')!
    const base = await Case.parse(await read(model), catalog)
    const options = { ...study, model, text, inputs: Object.fromEntries(study.inputs) }
    const { kase, warning } = await overlay(base, options, read)
    expect(warning).toBeUndefined()
    const table = kase.columns().tables.get('Bus')!
    const groups = table.read('partition.group', 0, table.ids.length) as Float64Array
    expect(
      expected.map((_, i) => groups.filter((g) => g === i).length).sort((a, b) => a - b),
    ).toEqual([...expected].sort((a, b) => a - b))
    expect(Number.isFinite((table.read('state.Vm', 0, 1) as Float64Array)[0])).toBe(true)
    expect(base.version).not.toBe(kase.version)
    expect(() => base.columns().tables.get('Bus')!.read('partition.group', 0, 1)).toThrow()
    const empty = await overlay(base, options, (file) =>
      file.endsWith('state.json') ? Promise.resolve(new TextEncoder().encode('{}')) : read(file),
    )
    expect(
      empty.kase.definition.tables.some((t) => t.fields.some((f) => f.name.startsWith('state.'))),
    ).toBe(false)
    const broken = await overlay(base, options, (file) =>
      file.endsWith('partition.json')
        ? Promise.resolve(new TextEncoder().encode('{}'))
        : read(file),
    )
    expect(broken.warning).toMatch(/partition_file/)
    expect(() => broken.kase.columns().tables.get('Bus')!.read('partition.group', 0, 1)).toThrow()
  },
)
it('keeps shared membership and rejects conflicting assignments', () => {
  const input = {
    name: 'root',
    partitions: [
      { name: 'A', internal: [9], external: [4] },
      { name: 'B', internal: [1], external: [4] },
    ],
  }
  const values = partition(input, [4, 9, 1])
  expect(values.labels).toEqual(['A', 'B', 'External'])
  expect([...values.group]).toEqual([2, 0, 1])
  expect(values.shared.get(0)).toEqual([0, 1])
  expect(() => partition(input, [4, 9, 1, 7])).toThrow('Missing bus')
  expect(() => partition(input, [4, 1])).toThrow('Unknown bus')
  expect(() =>
    partition(
      { ...input, partitions: [...input.partitions, { name: 'C', internal: [4] }] },
      [4, 9, 1],
    ),
  ).toThrow('Conflicting')
})

it('indexes nested subsystem records while preserving byte offsets', async () => {
  const file = new TextEncoder().encode(
    JSON.stringify({
      header: { format_version: 0.2 },
      buses: [{ number: 1, name: 'first' }],
      subsystems: [{ buses: [{ number: 7, name: 'last', mon: ['Vm'] }] }],
    }),
  )
  const kase = await Case.parse(file, catalog)
  expect(kase.columns().tables.get('Bus')!.ids).toEqual([1, 7])
  expect(kase.cell(kase.table('Bus'), 'name', 1)).toEqual('last')
})
it.each([
  { header: { format_version: 0.1 } },
  { buses: [{ number: 1, init: {} }] },
  { devices: [{ class: 'Branch', id: 'B1', params: { phase: 1 } }] },
  { monitors: [] },
])('rejects retired data %o', async (input) => {
  await expect(
    Case.parse(new TextEncoder().encode(JSON.stringify(input)), catalog),
  ).rejects.toThrow()
})
