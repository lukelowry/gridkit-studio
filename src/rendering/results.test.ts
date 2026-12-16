import { expect, it, vi } from 'vitest'

import { pack, unpack } from '../protocol/feed.js'
import { bridge } from '../webview/bridge.js'
import { ResultTiles } from './results.js'
vi.mock('../webview/bridge.js', () => ({ bridge: { request: vi.fn() } }))
vi.mock('./load.js', () => ({ loadLatkit: vi.fn() }))
vi.mock('latkit', () => ({
  Tiles: class {
    static async live(name: string) {
      return {
        name,
        cursor: { seq: 1n, recording: 'a' },
        apply: vi.fn(),
        destroy: vi.fn(),
      }
    }
  },
}))
it('shares one recording for the same field and tracks it by cursor', async () => {
  const sources = new ResultTiles('run')
  const request = vi.mocked(bridge.request)
  request
    .mockResolvedValueOnce('checkpoint')
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce('checkpoint')
    .mockResolvedValueOnce('archive')
  const start = { frames: 1, growing: true }
  const [a, b] = await Promise.all([
    sources.field(start, 'Bus', 'Vm'),
    sources.field(start, 'Bus', 'Vm'),
  ])
  expect(a).toBe(b)
  expect(request).toHaveBeenCalledTimes(1)
  expect(await sources.field({ ...start, frames: 2 }, 'Bus', 'Vm')).toBe(a)
  expect(request).toHaveBeenLastCalledWith(
    'recording',
    expect.objectContaining({ cursor: { seq: '1', recording: 'a' } }),
    expect.any(AbortSignal),
  )
  expect(await sources.field(start, 'Bus', 'Vm', 2)).not.toBe(a)
  const final = await sources.field({ ...start, frames: 2, growing: false }, 'Bus', 'Vm')
  expect(final).not.toBe(a)
  expect(a).toHaveProperty('destroy')
  if ('destroy' in a) expect(a.destroy).toHaveBeenCalledOnce()
  sources.clear()
  await expect(sources.field(start, 'Bus', 'Vm')).rejects.toThrow()
})
it('coalesces live progress while a recording request is pending', async () => {
  const sources = new ResultTiles('run')
  const request = vi.mocked(bridge.request).mockReset()
  let resolve!: (value: 'checkpoint') => void
  const response = new Promise<'checkpoint'>((done) => {
    resolve = done
  })
  request.mockReturnValueOnce(response).mockResolvedValueOnce('archive')
  const field = (frames: number, growing = true) => sources.field({ frames, growing }, 'Bus', 'Vm')
  const first = field(1)
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  const pending = [field(2), field(3), field(4, false), field(3)]
  resolve('checkpoint')
  const end = await first
  for (const value of await Promise.all(pending)) expect(value).toBe(end)
  expect(request).toHaveBeenCalledTimes(2)
  sources.clear()
})

it('carries live sequence and archive positions through JSON losslessly', () => {
  const update = {
    kind: 'published' as const,
    recording: 'x',
    seq: 2n ** 58n,
    archived: [[0n, 2n ** 57n]],
  }
  expect(unpack(JSON.parse(JSON.stringify(pack(update))))).toEqual(update)
})
