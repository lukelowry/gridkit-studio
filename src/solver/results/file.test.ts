import { appendFile, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { Tiles } from 'latkit'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { catalog } from '../../gridkit/definition.js'
import { Case } from '../../model/case.js'
import { unpack } from '../../protocol/feed.js'
import { loadNative } from '../../workers/native.js'
import { type Layout, readResults } from './decode.js'
import { ResultsFile } from './file.js'
import type { Writer } from './follow.js'
import { Recording } from './recording.js'
import { Store, Stores } from './store.js'

const signal = AbortSignal.any([])
const HEADER = 'time,Bus_A_Vm\n'
let directory: string
let stores: Stores
let kase: Case
const made: ResultsFile[] = []
beforeAll(async () => {
  await loadNative(createRequire(import.meta.url).resolve('latkit/wasm'))
  directory = await mkdtemp(join(tmpdir(), 'native-results-file-'))
  stores = new Stores(join(directory, 'cache'))
  kase = await Case.parse(
    new TextEncoder().encode('{"buses":[{"class":"Bus","number":1,"name":"A"}]}'),
    catalog,
  )
})
afterAll(async () => {
  for (const file of made) {
    await file.retire()
    await file.store.close()
  }
  await rm(directory, { recursive: true, force: true })
})
const reading = (path: string) => ({ path, revision: { uri: 'file:///case', version: 1 } })
async function create(name: string, csv: string, of = kase) {
  const path = join(directory, name + '.csv')
  await writeFile(path, csv)
  const file = new ResultsFile(of, await stores.create(path), reading(path))
  made.push(file)
  return file
}
async function through(file: ResultsFile, writer: Writer = 'done') {
  await file.ingest(
    signal,
    () => writer,
    () => {},
  )
  return file
}
function following(file: ResultsFile, progress = () => {}) {
  let writer: Writer = 'writing'
  const done = file.ingest(signal, () => writer, progress)
  return {
    reach: (frames: number) => vi.waitFor(() => expect(file.progress.frames).toBe(frames)),
    end: () => {
      writer = 'done'
      return done
    },
  }
}
const exact = (file: ResultsFile, at: number, id = 1, field = 'Vm') =>
  file.sample({ results: 'test', table: 'Bus', field, id, at }, signal)

function busRecording(rows: number) {
  const ids = Array.from({ length: rows }, (_, i) => i + 1)
  return new Recording(directory, 'Bus', 'Vm', ids, async (first, limit) => ({
    first,
    at: Float64Array.from({ length: limit - first }, (_, i) => (first + i) / 240),
    values: new Float64Array(rows * (limit - first)).fill(1.1),
  }))
}

describe('live recordings', () => {
  it('keeps a live reader within its budget when another reader checkpoints between batches', async () => {
    const source = busRecording(2000)
    const root = 'https://tiles.invalid/'
    try {
      await source.sync(250, false, undefined, signal)
      using reader = await Tiles.live('network', root + 'live.json', {
        fetch: (url) => source.read(url.slice(root.length), signal),
      })
      for (let end = 500; end <= 2500; end += 250) {
        const { recording, seq } = reader.cursor
        const updates = await source.sync(end, false, { recording, seq: String(seq) }, signal)
        if (!Array.isArray(updates)) throw Error('Expected live updates')
        for (const update of updates) await reader.apply(unpack(update))
        expect(reader.cursor.seq).toBe(seq + 1n)
        // Force pending archive writes to finish while the first reader is idle.
        expect(await source.sync(end, false, undefined, signal)).toBe('checkpoint')
      }
    } finally {
      await source.destroy()
    }
  })

  it('can record a field spanning 70,000 buses', async () => {
    const source = busRecording(70_000)
    try {
      expect(await source.sync(1, false, undefined, signal)).toBe('checkpoint')
      expect(await source.sync(2, true, undefined, signal)).toBe('archive')
    } finally {
      await source.destroy()
    }
  })
})

describe('indexed scientific results', () => {
  it('learns the CSV layout once across segments', async () => {
    const layout: Layout = {}
    const segment = async (csv: string) => {
      const values: number[] = []
      await readResults(
        Readable.from([Buffer.from(csv)]),
        kase,
        {
          signal,
          publish: (frames) => {
            values.push(...frames.values[0]!)
          },
        },
        layout,
      )
      return values
    }
    expect(await segment(HEADER + '0,1.5\n')).toEqual([1.5])
    const learned = layout.read
    expect(await segment('0.01,1.25\n')).toEqual([1.25])
    expect(layout.read).toBe(learned)
  })
  it('matches unordered sparse columns to stable numeric IDs', async () => {
    const three = await Case.parse(
      new TextEncoder().encode(
        JSON.stringify({
          buses: ['A', 'B', 'C'].map((name, i) => ({ class: 'Bus', number: i + 1, name })),
        }),
      ),
      catalog,
    )
    const file = await through(
      await create(
        'sparse',
        'time,Bus_C_Vm,Bus_A_Va,Other_x_y,bus_a_vm\n0,1.3,0.5,9,1.1\n1,1.4,0.6,9,1.2\n',
        three,
      ),
    )
    expect(file.layout.outputs).toEqual([
      { table: 'Bus', field: 'Vm', ids: [1, 3] },
      { table: 'Bus', field: 'Va', ids: [1] },
    ])
    expect((await exact(file, 0, 3)).value).toBe(1.3)
    expect((await exact(file, 0, 2)).value).toBeNull()
    await expect(through(await create('unmatched', 'time,Other_x_y\n0,1\n'))).rejects.toThrow(
      'No result columns match',
    )
  })
  it("reads GridKit's long layout as the wide one, completing a single sample at end of file", async () => {
    const long = 'sample,t,class,id,variable,value\n'
    const file = await through(await create('long', long + '0,0,Bus,A,Vm,1\n1,1,Bus,A,Vm,1.25\n'))
    expect(file.layout.outputs).toEqual([{ table: 'Bus', field: 'Vm', ids: [1] }])
    expect(file.progress.frames).toBe(2)
    expect((await exact(file, 1)).value).toBe(1.25)
    const only = await through(await create('long-one', long + '0,0,Bus,A,Vm,1\n'))
    expect(only.progress.frames).toBe(1)
    // A stopped writer leaves its only sample incomplete, like a truncated wide row.
    const stopped = await through(
      await create('long-stopped', long + '0,0,Bus,A,Vm,1\n'),
      'stopped',
    )
    expect(stopped.progress.frames).toBe(0)
  })
  it('keeps authoritative values and CSV after the original is replaced or deleted', async () => {
    const csv = HEADER + `0,${Math.PI}\n1,1.2345678901234567\n`
    const file = await through(await create('original', csv))
    await writeFile(file.layout.path, HEADER + '0,9\n')
    expect((await exact(file, 0)).value).toBe(Math.PI)
    await rm(file.layout.path)
    expect((await exact(file, 1)).value).toBe(1.2345678901234567)
    const out = join(directory, 'exact-export.csv')
    await file.exportCsv(out)
    expect(await readFile(out, 'utf8')).toBe(csv)
    await expect(file.exportCsv(file.layout.path)).rejects.toThrow('different file')
  })
  it('checkpoints once when its read ends, and resumes from where a read stopped', async () => {
    const rows = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => `${from + i},${from + i}\n`).join('')
    const file = await create('once', HEADER + rows(0, 3))
    const kept = vi.spyOn(file.store, 'checkpoint')
    const stop = new AbortController()
    const read = file.ingest(
      stop.signal,
      () => 'writing',
      () => {},
    )
    await vi.waitFor(() => expect(file.progress.frames).toBe(3))
    await appendFile(file.layout.path, rows(3, 6))
    await vi.waitFor(() => expect(file.progress.frames).toBe(6))
    // No checkpoint per segment.
    expect(kept).not.toHaveBeenCalled()
    expect(file.store.manifest).toBeUndefined()
    stop.abort()
    await expect(read).rejects.toThrow()
    expect(kept).toHaveBeenCalledTimes(1)
    expect(file.store.manifest).toMatchObject({ complete: false, frames: 6 })
    await appendFile(file.layout.path, rows(6, 9))
    const { folder, key, manifest } = file.store
    await file.store.close()
    const store = new Store(folder, key, manifest)
    const resumed = await ResultsFile.stored(kase, store, reading(file.layout.path))
    made.push(resumed)
    const again = vi.spyOn(store, 'checkpoint')
    await through(resumed)
    expect(resumed.progress.frames).toBe(9)
    expect((await exact(resumed, 2)).value).toBe(2)
    expect((await exact(resumed, 8)).value).toBe(8)
    expect(again).toHaveBeenCalledTimes(1)
    expect(store.manifest).toMatchObject({ complete: true, frames: 9 })
  })
  it('restores only committed blocks and rejects a truncated committed store', async () => {
    const file = await through(await create('restore', HEADER + '0,1\n1,2\n'))
    const { folder, key, manifest } = file.store
    await file.store.close()
    // Bytes an interrupted write left past the checkpoint are not part of the store.
    await appendFile(join(folder, 'raw.bin'), new Uint8Array(100))
    const store = new Store(folder, key, manifest)
    const reopened = await ResultsFile.stored(kase, store, reading(file.layout.path))
    made.push(reopened)
    expect(reopened.progress).toEqual(file.progress)
    expect((await exact(reopened, 1)).value).toBe(2)
    await store.close()
    await truncate(join(folder, 'raw.bin'), 8)
    const broken = new Store(folder, key, manifest)
    try {
      await expect(ResultsFile.stored(kase, broken, reading(file.layout.path))).rejects.toThrow(
        'truncated',
      )
    } finally {
      await broken.close()
    }
  })
  it('steps across duplicate and irregular timestamps using bounded disk reads', async () => {
    const times = [0, 0.01, 0.01, 12, 12, 100000]
    const file = await through(
      await create('irregular', HEADER + times.map((at, i) => `${at},${i}\n`).join('')),
    )
    await rm(file.layout.path)
    for (const at of [-1, ...times, 5, 20, 100001]) {
      expect(await file.step(at, 1)).toBe(times.find((time) => time > at) ?? times.at(-1))
      expect(await file.step(at, -1)).toBe(times.findLast((time) => time < at) ?? 0)
    }
    expect(await exact(file, 12)).toEqual({ at: 12, value: 4 })
  })
  it('checks cancellation before a recording reads disk', async () => {
    const file = await through(await create('cancel', HEADER + '0,1\n1,2\n'))
    const controller = new AbortController()
    controller.abort()
    const read = vi.spyOn(file.store, 'readRaw')
    await expect(
      file.recording({ results: 'test', table: 'Bus', field: 'Vm' }, controller.signal),
    ).rejects.toThrow()
    expect(read).not.toHaveBeenCalled()
  })
  it('gives native live readers a checkpoint, incremental frames and final publication', async () => {
    const file = await create('live', HEADER + '0,1\n1,2\n')
    const run = following(file)
    const request = { results: 'test', table: 'Bus', field: 'Vm', id: 1 }
    const root = 'https://tiles.invalid/'
    try {
      await run.reach(2)
      expect(await file.recording(request, signal)).toBe('checkpoint')
      using tiles = await Tiles.live('test', root + 'live.json', {
        fetch: (url) => file.tile({ ...request, file: url.slice(root.length) }, signal),
      })
      const from = () => ({ recording: tiles.cursor.recording, seq: String(tiles.cursor.seq) })
      const before = from()
      await appendFile(file.layout.path, '2,1.125\n3,2.25\n')
      await run.reach(4)
      const patches = await file.recording({ ...request, cursor: before }, signal)
      if (!Array.isArray(patches)) throw Error('Expected live updates')
      for (const p of patches) await tiles.apply(unpack(p))
      expect(tiles.cursor.seq).toBeGreaterThan(BigInt(before.seq))
      await run.end()
      const end = await file.recording({ ...request, cursor: from() }, signal)
      expect(end).toBe('archive')
      expect(await file.recording({ ...request, cursor: before }, signal)).toBe('archive')
      expect(
        (await file.tile({ ...request, file: 'frames.json' }, signal)).byteLength,
      ).toBeGreaterThan(0)
      await expect(file.tile({ ...request, file: '../../manifest.json' }, signal)).rejects.toThrow(
        'Unknown',
      )
      await expect(file.recording({ ...request, id: 2 }, signal)).rejects.toThrow('not recorded')
    } finally {
      await run.end()
    }
  })
  it('rejects ambiguous names instead of assigning a trace by order', async () => {
    await expect(
      through(await create('ambiguous', 'time,Bus_A_Vm,Bus_A_Vm\n0,1,2\n')),
    ).rejects.toThrow('Duplicate')
  })
  it('shows and exports the rows read before one that fails to decode', async () => {
    const rows = Array.from({ length: 40 }, (_, i) => `${i},1\n`).join('')
    const file = await create('partial', HEADER + rows)
    const reader = following(file)
    await reader.reach(40)
    // A segment that fails to decode adds neither frames nor bytes.
    await appendFile(file.layout.path, '40,2\n41,bad\n')
    await expect(reader.end()).rejects.toThrow('not a number')
    expect(file.progress).toMatchObject({ frames: 40, growing: false })
    expect(file.progress.error).toMatch('not a number')
    const out = join(directory, 'partial-export.csv')
    await file.exportCsv(out)
    expect(await readFile(out, 'utf8')).toBe(HEADER + rows)
  })
})
