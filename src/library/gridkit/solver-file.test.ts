import { expect, it } from 'vitest'

import { readSolver } from './solver-file.js'
const settings = {
  system_model_file: 'model.case.json',
  state_file: 'init.state.json',
  partition_file: 'p.json',
  events: [],
  tmax: 1,
}
it('keeps input paths and leaves output optional when viewing', () => {
  const study = readSolver(JSON.stringify({ ...settings, extra_file: 'new.json' }))
  expect(Object.fromEntries(study.inputs)).toEqual({
    system_model_file: 'model.case.json',
    state_file: 'init.state.json',
    partition_file: 'p.json',
    extra_file: 'new.json',
  })
  expect(study.output).toBeUndefined()
})
it.each([
  { tmax: 0 },
  { state_file: '' },
  { output_file: ' ' },
  { partition_file: false },
  { events: {} },
  { system_model_file: null },
  { output_layout: 'rows' },
  { output_format: 'binary', output_layout: 'long' },
  { output_format: 'binary', reference_file: 'x' },
])('rejects invalid solver options %o', (options) => {
  expect(() => readSolver(JSON.stringify({ ...settings, ...options }))).toThrow()
})
