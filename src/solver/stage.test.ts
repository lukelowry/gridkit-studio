import { expect, it } from 'vitest'

import { stageSolver } from './stage.js'

it('stages only top-level paths, preserving precise numbers and nested properties', () => {
  const rest = '"id":9007199254740993,"events":[{"output_file":"event"}]'
  const text =
    '{"system_model_file":"case","reference_file":"ref","output_file":"out",' + rest + '}'
  const staged = stageSolver(text, 'a "new" file', {
    system_model_file: 'C:\\case',
    reference_file: 'ref2',
  })
  expect(staged).toContain(rest)
  expect(JSON.parse(staged)).toMatchObject({
    system_model_file: 'C:\\case',
    reference_file: 'ref2',
    output_file: 'a "new" file',
  })
})
it('rejects duplicate input paths, missing outputs and unmapped files', () => {
  expect(() =>
    stageSolver('{"state_file":"a","state_file":"b","output_file":"out"}', 'draft', {
      state_file: 's',
    }),
  ).toThrow('Duplicate state_file')
  expect(() => stageSolver('{}', 'draft', {})).toThrow('Missing output_file')
  expect(() => stageSolver('{"other_file":"foo","output_file":"out"}', 'draft', {})).toThrow(
    'Invalid other_file',
  )
})
