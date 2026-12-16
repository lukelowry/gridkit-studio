import { expect, it, vi } from 'vitest'

import { checkOutput } from './solver.js'

vi.mock('node:fs/promises', () => {
  // Two distinct file IDs observed on NTFS that round to the same Number.
  const inspect = async (path: string, options?: { bigint?: boolean }) => {
    const id = path === 'state.json' ? 77405618597558036n : 77405618597558039n
    return { isFile: () => true, dev: 1n, ino: options?.bigint ? id : Number(id) }
  }
  return { stat: inspect, lstat: inspect }
})

it('compares exact file IDs when checking solver output against inputs', async () => {
  await expect(checkOutput('out.csv', ['state.json'])).resolves.toBeUndefined()
  await expect(checkOutput('out.csv', ['alias.csv'])).rejects.toThrow('refers to an input')
})
