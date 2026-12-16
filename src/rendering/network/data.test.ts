import { createRequire } from 'node:module'

import { Patch } from 'latkit'
import { beforeAll, expect, it, vi } from 'vitest'

import type { Summary } from '../../protocol/messages.js'
import { bridge } from '../../webview/bridge.js'
import { loadNative } from '../../workers/native.js'
import { NetworkView } from './view.js'

vi.mock('../../webview/bridge.js', () => ({ bridge: { request: vi.fn() } }))
vi.mock('../load.js', () => ({ loadLatkit: vi.fn() }))
beforeAll(() => loadNative(createRequire(import.meta.url).resolve('latkit/wasm')))
const summary: Summary = {
  uri: 'file:///test',
  version: 1,
  name: 'Test',
  fingerprint: 'a',
  counts: { Bus: 1 },
  identities: { Bus: 'id' },
  recording: { listed: {}, anything: false },
  definition: {
    tables: [],
    drawing: {
      geographic: true,
      vertices: [{ table: 'Bus', position: ['x', 'y'], label: 'name' }],
      edges: [],
    },
  },
}
const initial = {
  key: 'a',
  bytes: new Patch('case').replace('Bus', [1], { x: [1], y: [2] }).toBytes(),
}
it('adds just the missing columns and reuses the projection when toggling labels', async () => {
  const request = vi.mocked(bridge.request).mockReset()
  request.mockResolvedValueOnce(initial).mockResolvedValueOnce({
    key: 'a',
    bytes: new Patch('case').set('Bus', [1], { name: ['North'] }).toBytes(),
  })
  const view = new NetworkView()
  try {
    const first = await view.prepare(summary)
    const labeled = await view.prepare(summary, {}, true)
    expect(labeled?.data).toBe(first?.data)
    expect(labeled?.data.get('Bus', 1, 'x')).toBe(1)
    expect(labeled?.data.get('Bus', 1, 'name')).toBe('North')
    expect(request).toHaveBeenLastCalledWith(
      'caseRows',
      expect.objectContaining({ fields: [{ table: 'Bus', fields: ['name'], extend: true }] }),
      expect.any(AbortSignal),
    )
    await view.prepare(summary)
    await view.prepare(summary, {}, true)
    expect(request).toHaveBeenCalledTimes(2)
  } finally {
    view.clear()
  }
})
it('preserves the displayed revision across failed, superseded and inconsistent reads', async () => {
  const request = vi.mocked(bridge.request).mockReset()
  request
    .mockResolvedValueOnce(initial)
    .mockRejectedValueOnce(new Error('read failed'))
    .mockResolvedValueOnce({ ...initial, next: { table: 0, offset: 1 } })
    .mockResolvedValueOnce({ ...initial, key: 'c' })
  const view = new NetworkView()
  try {
    const first = await view.prepare(summary)
    const next = { ...summary, version: 2 }
    await expect(view.prepare(next)).rejects.toThrow('read failed')
    await expect(view.prepare(next)).rejects.toThrow('case changed')
    const late = view.prepare(next)
    await view.prepare(summary)
    expect(await late).toBeUndefined()
    expect(first?.data.get('Bus', 1, 'x')).toBe(1)
  } finally {
    view.clear()
  }
})
