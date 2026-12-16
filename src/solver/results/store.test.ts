import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Stamp } from './stamp.js'
import { type Checkpoint, FORMAT, Stores } from './store.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'gridkit-stores-'))
})
afterEach(() => rm(root, { recursive: true, force: true }))

const stamp = (frames: number, modified = 1): Stamp => ({
  file: '1:1',
  size: frames * 10,
  modified: String(modified),
  changed: String(modified),
})

const manifest = (path: string, frames: number, modified = 1, complete = true): Checkpoint => ({
  path,
  stamp: stamp(frames, modified),
  read: frames * 10,
  fingerprint: 'case',
  header: ['time', 'Bus_A_Vm'],
  frames,
  domain: [0, frames - 1],
  domains: {},
  complete,
})

/** A committed store of `frames` frames of two rows, two frames per block. */
async function stored(stores: Stores, path: string, frames: number, modified = 1, complete = true) {
  const store = await stores.create(path)
  store.shape([2])
  for (let k = 0; k * 2 < frames; k++) {
    const count = Math.min(2, frames - k * 2)
    // Frame-major: row r of frame t is 100 t + r.
    const values = Float64Array.from(
      { length: 2 * count },
      (_, i) => 100 * (k * 2 + (i >> 1)) + (i & 1),
    )
    await store.writeRaw(
      k * 2,
      Float64Array.from({ length: count }, (_, i) => k * 2 + i),
      [values],
    )
  }
  await store.writeSource(new Uint8Array(frames * 10), 0)
  await store.checkpoint(manifest(path, frames, modified, complete))
  return store
}

const folders = async (owner = process.pid) =>
  (await readdir(join(root, FORMAT, String(owner))).catch(() => [])).length

/** The pid of a process that has exited, like a closed window's extension host. */
async function exited(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await new Promise((resolve) => child.once('exit', resolve))
  return child.pid!
}

describe('the stores of the results files a worker reads', () => {
  it('reads back each row of a block as one run of its frames, and only the rows asked for', async () => {
    const stores = new Stores(root)
    const store = await stored(stores, join(root, 'a.csv'), 5)
    // Block 1 has frames 2 and 3: row 0's two frames, then row 1's.
    expect(Array.from((await store.readRaw(store.raw[1]!, 0, [0, 1])).values)).toEqual([
      200, 201, 300, 301,
    ])
    expect(Array.from((await store.readRaw(store.raw[1]!, 0, [1])).values)).toEqual([201, 301])
    expect(Array.from((await store.readRaw(store.raw[1]!, 0, [1, 0], 1, 1)).values)).toEqual([
      301, 300,
    ])
    expect(Array.from((await store.readRaw(store.raw[1]!, 0, [1, 1], 0, 2)).values)).toEqual([
      201, 201, 301, 301,
    ])
    expect(Array.from((await store.readRaw(store.raw[2]!, 0, [0, 1])).values)).toEqual([400, 401])
    expect(Array.from(await store.times(store.raw[1]!))).toEqual([2, 3])
    await stores.release(store)
  })

  it('restores its last checkpoint when reopened, whatever a read wrote after it', async () => {
    const stores = new Stores(root)
    const path = join(root, 'a.csv')
    const store = await stored(stores, path, 4, 1, false)
    await stores.release(store)
    // A read resumes it and writes another block, then closes without a checkpoint.
    const read = await stores.find(path, stamp(4), 'case')
    await read!.restore()
    await read!.writeRaw(4, Float64Array.of(4, 5), [Float64Array.of(400, 401, 500, 501)])
    expect(read!.raw).toHaveLength(3)
    await stores.release(read!)
    // The next read finds the checkpointed state and appends its frames after it.
    const again = await stores.find(path, stamp(4), 'case')
    await again!.restore()
    expect(again!.raw).toHaveLength(2)
    await again!.writeRaw(4, Float64Array.of(4), [Float64Array.of(900, 901)])
    expect(Array.from((await again!.readRaw(again!.raw[2]!, 0, [0, 1])).values)).toEqual([900, 901])
    await stores.release(again!)
  })

  it('finds a complete store only for the same, unchanged file and the same case', async () => {
    const stores = new Stores(root)
    const path = join(root, 'a.csv')
    const store = await stored(stores, path, 4)
    await stores.release(store)
    const now = stamp(4)
    expect(await stores.find(path, now, 'case')).toBe(store)
    // Rewritten, with or without its time set back, or replaced by another file.
    expect(await stores.find(path, { ...now, modified: '2' }, 'case')).toBeUndefined()
    expect(await stores.find(path, { ...now, changed: '2' }, 'case')).toBeUndefined()
    expect(await stores.find(path, { ...now, file: '1:2' }, 'case')).toBeUndefined()
    expect(await stores.find(path, now, 'another case')).toBeUndefined()
    expect(await stores.find(join(root, 'b.csv'), now, 'case')).toBeUndefined()
  })

  it('gives a partial store to one reader at a time', async () => {
    const stores = new Stores(root)
    const path = join(root, 'a.csv')
    await stores.release(await stored(stores, path, 4, 1, false))
    // The file has grown since, so one reader resumes the read.
    const now = { ...stamp(6), modified: '2', changed: '2' }
    const reader = await stores.find(path, now, 'case')
    expect(reader?.manifest).toMatchObject({ frames: 4, complete: false })
    expect(await stores.find(path, now, 'case')).toBeUndefined()
    await stores.release(reader!)
    expect(await stores.find(path, now, 'case')).toBe(reader)
    await reader!.checkpoint(manifest(path, 6, 2))
    expect(await stores.find(path, now, 'case')).toBe(reader)
    await stores.release(reader!)
    await stores.release(reader!)
  })

  it('discards an unusable store, so its file is read again', async () => {
    const stores = new Stores(root)
    const path = join(root, 'a.csv')
    const store = await stored(stores, path, 4)
    await stores.release(store)
    const found = await stores.find(path, stamp(4), 'case')
    await stores.discard(found!)
    expect(await stores.find(path, stamp(4), 'case')).toBeUndefined()
    expect(await folders()).toBe(0)
  })

  it('keeps only the latest store of a file once nothing reads the earlier one', async () => {
    const stores = new Stores(root)
    const path = join(root, 'a.csv')
    const first = await stored(stores, path, 4)
    const second = await stored(stores, path, 6, 2)
    // The first is still in use, so it stays until released, then is removed.
    expect(await folders()).toBe(2)
    await stores.release(first)
    expect(await folders()).toBe(1)
    await stores.release(second)
    expect(await folders()).toBe(1)
    await stores.release(await stores.create(path))
    expect(await folders()).toBe(1)
  })

  it('discards a corrupt timestamp without blocking other recordings or new runs', async () => {
    const before = new Stores(root)
    const valid = join(root, 'a.csv')
    const damaged = join(root, 'b.csv')
    await (await stored(before, valid, 4)).close()
    const bad = await stored(before, damaged, 4)
    await bad.close()
    await writeFile(
      join(bad.folder, 'manifest.json'),
      JSON.stringify({ ...bad.manifest, stamp: { ...stamp(4), modified: 'bad time' } }),
    )
    const after = new Stores(root)
    await after.sweep()
    expect(await folders()).toBe(1)
    expect(await after.find(damaged, stamp(4), 'case')).toBeUndefined()
    const intact = await after.find(valid, stamp(4), 'case')
    expect((await intact?.restore())?.header).toEqual(['time', 'Bus_A_Vm'])
    await after.release(intact!)
    await after.release(await stored(after, damaged, 4))
  })

  it('rejects a cached block pointing at another column', async () => {
    const before = new Stores(root)
    const path = join(root, 'a.csv')
    const file = await stored(before, path, 2)
    await file.close()
    const index = join(file.folder, 'index.jsonl')
    const text = await readFile(index, 'utf8')
    await writeFile(index, text.replace('"fields":[16]', '"fields":[17]'))
    const after = new Stores(root)
    await after.sweep()
    const found = await after.find(path, stamp(2), 'case')
    await expect(found!.restore()).rejects.toMatchObject({ code: 'results-lost' })
    await after.discard(found!)
  })

  it('sweeps all but the latest store of each output when a worker starts', async () => {
    const before = new Stores(root)
    const [a, b] = [join(root, 'a.csv'), join(root, 'b.csv')]
    for (const store of [
      await stored(before, a, 4, 1),
      await stored(before, a, 4, 2),
      await stored(before, b, 4),
    ])
      await store.close()
    // A window that died while writing leaves a store without a manifest.
    await before.create(a)
    expect(await folders()).toBe(4)
    const after = new Stores(root)
    await after.sweep()
    expect(await folders()).toBe(2)
    expect((await after.find(a, stamp(4, 2), 'case'))?.manifest?.stamp.modified).toBe('2')
  })

  it('never sweeps the stores of a window still open, and adopts those of a closed one', async () => {
    const [a, b] = [join(root, 'a.csv'), join(root, 'b.csv')]
    // Another open window writes a store of a file this window's sessions never name.
    const open = process.ppid
    const writing = await new Stores(root, open).create(b)
    // A closed window left a complete store of a file this window's sessions name.
    const gone = await exited()
    await (await stored(new Stores(root, gone), a, 4)).close()
    // Folders that belong to no window, or to another format, are not current stores.
    await mkdir(join(root, FORMAT, 'stray'))
    await mkdir(join(root, 'other-format', String(gone)), { recursive: true })
    const mine = new Stores(root)
    await mine.sweep()
    expect(await folders(open)).toBe(1)
    expect((await mine.find(a, stamp(4), 'case'))?.manifest?.frames).toBe(4)
    expect(await readdir(root)).toEqual([FORMAT])
    expect((await readdir(join(root, FORMAT))).sort()).toEqual(
      [String(open), String(process.pid)].sort(),
    )
    writing.shape([2])
    await writing.writeRaw(0, Float64Array.of(0, 1), [Float64Array.of(1, 2, 3, 4)])
    await writing.close()
  })
})
