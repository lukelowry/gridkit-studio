import { describe, expect, it, vi } from 'vitest'

import { Case } from '../library/case.js'
import { catalog } from '../library/gridkit/definition.js'
import { diagnose } from '../library/issues.js'
import { summarize } from './parsed.js'

const text = '{"buses":[{"class":"Bus","number":1,"name":"one","params":{"kv":230}}]}'
const signal = () => new AbortController().signal
const parse = (content: string, signal?: AbortSignal) =>
  Case.parse(new TextEncoder().encode(content), catalog, { signal })

describe('indexed case opening', () => {
  it('publishes metadata and selected columns without decoding unrelated values', async () => {
    const kase = await parse(text)
    const kv = kase.table('Bus').fields.get('params.kv')!
    const decoding = vi.spyOn(kv, 'chunks', 'get')
    expect((await summarize(kase, { uri: 'file:///one', version: 1 })).counts.Bus).toBe(1)
    const data = kase.columns().tables.get('Bus')!
    const names = data.read('name', 0, 1)
    expect(names).toEqual(['one'])
    expect(decoding).not.toHaveBeenCalled()
    // Diagnostics are computed once, and check an unread number from its bytes without decoding.
    const issues = await diagnose(kase, signal())
    expect(await diagnose(kase, signal())).toBe(issues)
    expect(decoding).not.toHaveBeenCalled()
    const values = data.read('params.kv', 0, 1)
    expect(values).toEqual(Float64Array.of(230))
    expect(decoding).toHaveBeenCalled()
    expect(data.read('name', 0, 1)).toEqual(names)
  })

  it('computes geographic layout and robust voltage levels for a partially collocated grid', async () => {
    const buses = [69, 69, 345, 500].map((kv, i) => ({
      class: 'Bus',
      number: i + 1,
      params: { kv },
      extension: { longitude: [0, 0, 3, 3][i], latitude: [0, 0, 4, 4][i] },
    }))
    const devices = [1, 2].map((number) => ({
      class: 'Branch',
      id: 'B' + number,
      ports: { bus1: number, bus2: number + 1 },
    }))
    const drawing = async () => {
      const grid = await parse(JSON.stringify({ buses, devices }))
      return (await summarize(grid, { uri: 'file:///test', version: 1 })).definition.drawing
        .metrics!
    }
    const metrics = await drawing()
    expect(metrics.placed).toBe(true)
    expect(metrics.extent).toBeCloseTo(5, 2)
    expect(metrics.spacing).toBeCloseTo(5, 2)
    expect(metrics.voltage).toEqual({ low: 69, high: 500, foreground: 500 })
    Reflect.deleteProperty(buses[0]!.extension, 'latitude')
    expect((await drawing()).placed).toBe(false)
  })

  it('cancellation applies to parses and validation, without poisoning later reads', async () => {
    const kase = await parse(text, signal())
    const controller = new AbortController()
    controller.abort(new Error('superseded'))
    await expect(parse(text, controller.signal)).rejects.toThrow('superseded')
    await expect(diagnose(kase, controller.signal)).rejects.toThrow('superseded')
    expect(await diagnose(kase, signal())).toEqual(await diagnose(await parse(text), signal()))
  })
})
