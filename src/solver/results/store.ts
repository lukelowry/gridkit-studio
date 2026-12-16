/** On-disk result blocks, committed by one atomic manifest write. */
import { z } from 'zod'

import { randomUUID } from '../../platform/crypto.js'
import {
  type FileHandle,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from '../../platform/files.js'
import { alive, owner as ownerId } from '../../platform/host.js'
import { dirname, join } from '../../platform/path.js'
import { problem } from '../../protocol/errors.js'
import { fileKey, same, type Stamp } from './stamp.js'

export interface FrameBlock {
  readonly first: number
  readonly at: Float64Array
  readonly values: Float64Array
}

export const FORMAT = 'results-latkit-1'
/** A store that no longer matches its manifest, so the results file must be read again. */
export const lost = (message: string, cause?: unknown) =>
  problem('results-lost', message, cause === undefined ? {} : { cause })
const READ_BYTES = 4 << 20
/** Raw frames on disk: the times, then each field's values, row by row. */
export interface RawIndex {
  readonly kind: 'raw'
  readonly first: number
  readonly count: number
  readonly start: number
  readonly end: number
  readonly at: number
  readonly fields: readonly number[]
}
/** Validate each entry before it can participate in the startup sweep. */
const count = z.int().nonnegative()
const timestamp = z.string().regex(/^-?\d{1,24}$/)
const range = z.tuple([z.number(), z.number()]).readonly()
const manifestSchema = z.object({
  format: z.literal(FORMAT),
  path: z.string().min(1),
  stamp: z.object({ file: z.string(), size: count, modified: timestamp, changed: timestamp }),
  read: count,
  fingerprint: z.string(),
  long: z.object({ at: z.array(count).readonly(), width: count }).optional(),
  frames: count,
  domain: range,
  domains: z.record(z.string(), z.record(z.string(), range)),
  complete: z.boolean(),
  rows: z.array(count).readonly(),
  rawBytes: count,
  indexBytes: count,
})
type Manifest = z.infer<typeof manifestSchema>
/** The state a resumed read needs, kept apart from the manifest because it grows with the file. */
interface Resume {
  readonly header: readonly string[]
}
export type Checkpoint = Omit<Manifest, 'format' | 'rows' | 'rawBytes' | 'indexBytes'> & Resume
const missing = (error: unknown) => (error as { code?: unknown } | null)?.code === 'ENOENT'
async function readAll(file: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  for (let read = 0; read < bytes.length;) {
    const { bytesRead } = await file.read(bytes, read, bytes.length - read, position + read)
    if (!bytesRead) throw lost('A results store ends before what it says it holds.')
    read += bytesRead
  }
}
async function writeAll(file: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  for (let written = 0; written < bytes.length;) {
    const { bytesWritten } = await file.write(
      bytes,
      written,
      bytes.length - written,
      position + written,
    )
    if (!bytesWritten) throw new Error('A results store write made no progress.')
    written += bytesWritten
  }
}
/** Removes `folder` if possible. One that Windows keeps open is left for a later sweep. */
const removeFolder = (folder: string) =>
  rm(folder, { recursive: true, force: true }).catch(() => {})
async function manifestOf(folder: string): Promise<Manifest | undefined> {
  try {
    return manifestSchema.parse(JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8')))
  } catch {
    return undefined
  }
}
export class Store {
  readonly raw: RawIndex[] = []
  #rows: readonly number[] = []
  /** Cached per selection, because a window reads many blocks with one selection. */
  readonly #orders = new WeakMap<readonly number[], { rows: number; order: Uint32Array }>()
  #manifest?: Manifest
  #rawBytes = 0
  #indexBytes = 0
  #files?: Promise<[FileHandle, FileHandle, FileHandle]>
  #restoring?: Promise<Resume | undefined>
  constructor(
    readonly folder: string,
    readonly key: string,
    manifest?: Manifest,
    private readonly owner?: Stores,
  ) {
    this.#manifest = manifest
    if (manifest) {
      this.#rows = manifest.rows
      this.#rawBytes = manifest.rawBytes
      this.#indexBytes = manifest.indexBytes
    }
  }
  get manifest(): Manifest | undefined {
    return this.#manifest
  }
  get bytes(): number {
    return this.raw.length * (64 + this.#rows.length * 8)
  }
  shape(rows: readonly number[]): void {
    if (this.#rows.length && JSON.stringify(rows) !== JSON.stringify(this.#rows))
      throw new Error('Result store shape changed.')
    this.#rows = [...rows]
  }
  #handles(): Promise<[FileHandle, FileHandle, FileHandle]> {
    if (this.#files) return this.#files
    const opening = (this.#files = (async () => {
      const handles: FileHandle[] = []
      try {
        for (const name of ['raw.bin', 'index.jsonl', 'source.bin'])
          handles.push(await open(join(this.folder, name), this.#manifest ? 'r+' : 'w+'))
        return handles as [FileHandle, FileHandle, FileHandle]
      } catch (error) {
        await Promise.allSettled(handles.map((file) => file.close()))
        // A file the manifest lists that is missing means the store is lost.
        throw this.#manifest && missing(error)
          ? lost('A results store lacks a file it holds.', error)
          : error
      }
    })())
    opening.catch(() => {
      if (this.#files === opening) this.#files = undefined
    })
    return opening
  }
  /** Loads the last checkpoint once per open, truncating anything written after it. */
  restore(): Promise<Resume | undefined> {
    if (this.#restoring) return this.#restoring
    const restoring = (this.#restoring = this.#restore())
    restoring.catch(() => {
      if (this.#restoring === restoring) this.#restoring = undefined
    })
    return restoring
  }
  async #restore(): Promise<Resume | undefined> {
    const manifest = this.#manifest
    if (!manifest) return undefined
    const files = await this.#handles()
    const sizes = [manifest.rawBytes, manifest.indexBytes, manifest.read]
    for (let i = 0; i < files.length; i++) {
      if ((await files[i]!.stat()).size < sizes[i]!)
        throw lost('A committed result store is truncated.')
    }
    let resume: Resume & { read?: unknown; frames?: unknown }
    try {
      resume = JSON.parse(await readFile(join(this.folder, 'resume.json'), 'utf8')) as typeof resume
    } catch (error) {
      if (error instanceof SyntaxError || missing(error))
        throw lost('A results store lacks what a read takes it up with.', error)
      throw error
    }
    if (
      !resume ||
      resume.read !== manifest.read ||
      resume.frames !== manifest.frames ||
      !Array.isArray(resume.header) ||
      !resume.header.every((name) => typeof name === 'string')
    )
      throw lost('A results store was only partly written.')
    const bytes = new Uint8Array(manifest.indexBytes)
    await readAll(files[1], bytes, 0)
    this.raw.length = 0
    let expected = 0
    let offset = 0
    try {
      for (const line of new TextDecoder().decode(bytes).split('\n')) {
        if (!line) continue
        const index = JSON.parse(line) as RawIndex
        if (
          !Number.isSafeInteger(index.first) ||
          !Number.isSafeInteger(index.count) ||
          index.first < 0 ||
          index.count < 1 ||
          !Number.isFinite(index.start) ||
          !Number.isFinite(index.end) ||
          index.end < index.start
        )
          throw new Error('Invalid results block index.')
        if (
          index.kind !== 'raw' ||
          index.first !== expected ||
          index.at !== offset ||
          !Array.isArray(index.fields) ||
          index.fields.length !== this.#rows.length
        )
          throw new Error('Results block index is not consecutive.')
        offset += index.count * 8
        for (let i = 0; i < this.#rows.length; i++) {
          if (index.fields[i] !== offset) throw new Error('Invalid results column offset.')
          offset += index.count * this.#rows[i]! * 8
        }
        expected += index.count
        this.raw.push(index)
      }
      if (expected !== manifest.frames || offset !== manifest.rawBytes)
        throw new Error('Results checkpoint does not match the stored frames.')
    } catch (error) {
      throw lost('A results store is damaged.', error)
    }
    // Discard bytes past the checkpoint, left by an interrupted write.
    for (let i = 0; i < files.length; i++) await files[i]!.truncate(sizes[i])
    this.#rawBytes = manifest.rawBytes
    this.#indexBytes = manifest.indexBytes
    return { header: resume.header }
  }
  async #index(index: RawIndex): Promise<void> {
    const bytes = new TextEncoder().encode(JSON.stringify(index) + '\n')
    const files = await this.#handles()
    await writeAll(files[1], bytes, this.#indexBytes)
    this.#indexBytes += bytes.byteLength
  }
  async writeRaw(first: number, at: Float64Array, fields: readonly Float64Array[]): Promise<void> {
    if (!at.length) return
    const previous = this.raw.at(-1)
    if (
      first !== (previous ? previous.first + previous.count : 0) ||
      fields.length !== this.#rows.length
    )
      throw new Error('Nonconsecutive result frames.')
    const [file] = await this.#handles()
    const timeOffset = this.#rawBytes
    await writeAll(file, new Uint8Array(at.buffer, at.byteOffset, at.byteLength), this.#rawBytes)
    this.#rawBytes += at.byteLength
    const offsets: number[] = []
    for (let f = 0; f < fields.length; f++) {
      const rows = this.#rows[f]!
      const values = fields[f]!
      if (values.length !== rows * at.length) throw new Error('Invalid raw result dimensions.')
      const block = new Float64Array(values.length)
      for (let row = 0; row < rows; row++)
        for (let t = 0; t < at.length; t++) block[row * at.length + t] = values[t * rows + row]!
      offsets.push(this.#rawBytes)
      await writeAll(file, new Uint8Array(block.buffer), this.#rawBytes)
      this.#rawBytes += block.byteLength
    }
    const index: RawIndex = {
      kind: 'raw',
      first,
      count: at.length,
      start: at[0]!,
      end: at.at(-1)!,
      at: timeOffset,
      fields: offsets,
    }
    await this.#index(index)
    this.raw.push(index)
  }
  async times(index: RawIndex, offset = 0, count = index.count - offset): Promise<Float64Array> {
    if (offset < 0 || count < 0 || offset + count > index.count)
      throw new Error('Invalid time slice.')
    const [file] = await this.#handles()
    const at = new Float64Array(count)
    await readAll(file, new Uint8Array(at.buffer), index.at + offset * 8)
    return at
  }
  /** Indexes into `selected` in disk order. */
  #order(selected: readonly number[], rows: number): Uint32Array {
    const known = this.#orders.get(selected)
    if (known?.rows === rows) return known.order
    for (const place of selected)
      if (!Number.isSafeInteger(place) || place < 0 || place >= rows)
        throw new Error('Invalid recorded row.')
    const order = Uint32Array.from(selected, (_, i) => i).sort(
      (a, b) => selected[a]! - selected[b]!,
    )
    this.#orders.set(selected, { rows, order })
    return order
  }
  /** Reads `count` entries of each selected row of a plane of `rows` rows by `span` entries,
   *  merging adjacent rows into reads of about READ_BYTES. */
  async #plane<T extends Float64Array | Float32Array>(
    file: FileHandle,
    start: number,
    span: number,
    rows: number,
    selected: readonly number[],
    offset: number,
    count: number,
    into: T,
    base = 0,
  ): Promise<void> {
    const width = into.BYTES_PER_ELEMENT
    const order = this.#order(selected, rows)
    for (let first = 0; first < order.length;) {
      const place = selected[order[first]!]!
      let stop = first + 1
      while (
        stop < order.length &&
        selected[order[stop]!] === place + stop - first &&
        ((stop - first) * span + count) * width <= READ_BYTES
      )
        stop++
      const block = new (into.constructor as new (length: number) => T)(
        (stop - first - 1) * span + count,
      )
      await readAll(file, new Uint8Array(block.buffer), start + (place * span + offset) * width)
      for (let row = first; row < stop; row++)
        for (let t = 0; t < count; t++)
          into[(base + t) * selected.length + order[row]!] = block[(row - first) * span + t]!
      first = stop
    }
  }
  async readRaw(
    index: RawIndex,
    field: number,
    places: readonly number[],
    offset = 0,
    count = index.count - offset,
  ): Promise<FrameBlock> {
    const at = await this.times(index, offset, count)
    const [file] = await this.#handles()
    const values = new Float64Array(count * places.length)
    await this.#plane(
      file,
      index.fields[field]!,
      index.count,
      this.#rows[field]!,
      places,
      offset,
      count,
      values,
    )
    return { first: index.first + offset, at, values }
  }
  async writeSource(bytes: Uint8Array, position: number): Promise<void> {
    const files = await this.#handles()
    await writeAll(files[2], bytes, position)
  }
  /** Commits the store once every file is synced. resume.json goes first, so a manifest that
   *  disagrees with it marks a partial commit. */
  async checkpoint({ header, ...value }: Checkpoint): Promise<void> {
    const files = await this.#handles()
    await Promise.all(files.map((file) => file.sync()))
    const written: Manifest = {
      ...value,
      format: FORMAT,
      rows: this.#rows,
      rawBytes: this.#rawBytes,
      indexBytes: this.#indexBytes,
    }
    const write = async (name: string, content: object) => {
      const draft = join(this.folder, `${name}.draft`)
      await writeFile(draft, JSON.stringify(content), { flush: true })
      await rename(draft, join(this.folder, name))
    }
    await write('resume.json', { read: value.read, frames: value.frames, header })
    await write('manifest.json', written)
    this.#manifest = written
    // A later restore while the store is open returns the state just written.
    this.#restoring = Promise.resolve({ header })
    await this.owner?.finished(this)
  }
  async close(remove = false): Promise<void> {
    const files = this.#files
    this.#files = undefined
    this.#restoring = undefined
    await files
      ?.then((handles) => Promise.allSettled(handles.map((file) => file.close())))
      .catch(() => {})
    if (remove) await removeFolder(this.folder)
  }
}

export class Stores {
  /** The latest committed store of each results file. */
  readonly #latest = new Map<string, Store>()
  /** Reader counts. */
  readonly #using = new Map<Store, number>()
  #swept: Promise<void> = Promise.resolve()
  readonly #own: string

  constructor(
    readonly root: string,
    owner: string | number = ownerId,
  ) {
    this.root = join(root, FORMAT)
    this.#own = join(this.root, String(owner))
  }

  /** Adopt the latest committed store for each output. Every open rechecks the file stamp and model. */
  sweep(): Promise<void> {
    return (this.#swept = this.#sweep())
  }

  async #sweep(): Promise<void> {
    await mkdir(this.#own, { recursive: true })
    const formats = dirname(this.root)
    for (const name of await readdir(formats).catch(() => []))
      if (name !== FORMAT) await removeFolder(join(formats, name))
    for (const name of await readdir(this.root).catch(() => [])) {
      const folder = join(this.root, name)
      const window = /^(?:\d+|[\da-f-]{36})$/.test(name) ? name : undefined
      if (folder === this.#own || (window !== undefined && (await alive(window)))) continue
      // A closed window's stores are moved, never copied, into this window's folder.
      if (window !== undefined)
        for (const store of await readdir(folder).catch(() => []))
          await rename(join(folder, store), join(this.#own, store)).catch(() => {})
      await removeFolder(folder)
    }
    const names = await readdir(this.#own).catch(() => [])
    const found = await Promise.all(
      names.map(async (name) => {
        const folder = join(this.#own, name)
        return { folder, manifest: await manifestOf(folder) }
      }),
    )
    const gone: string[] = []
    for (const { folder, manifest } of found) {
      const key = manifest && fileKey(manifest.path)
      if (!key) {
        gone.push(folder)
        continue
      }
      // A process which stopped mid-recording can leave unreferenced derived tiles.
      for (const name of await readdir(folder))
        if (/^tiles-[a-f0-9-]{36}$/.test(name)) await removeFolder(join(folder, name))
      const latest = this.#latest.get(key)
      if (latest && BigInt(latest.manifest!.stamp.modified) >= BigInt(manifest.stamp.modified))
        gone.push(folder)
      else {
        if (latest) gone.push(latest.folder)
        this.#latest.set(key, new Store(folder, key, manifest, this))
      }
    }
    // Bound the restart cache even if a workspace sees a succession of unique output paths.
    const recent = [...this.#latest.values()].sort((a, b) =>
      Number(BigInt(b.manifest!.stamp.modified) - BigInt(a.manifest!.stamp.modified)),
    )
    for (const store of recent.slice(32)) {
      this.#latest.delete(store.key)
      gone.push(store.folder)
    }
    await Promise.all(gone.map(removeFolder))
  }

  #use(store: Store): Store {
    this.#using.set(store, (this.#using.get(store) ?? 0) + 1)
    return store
  }

  async create(path: string): Promise<Store> {
    await this.#swept
    const folder = join(this.#own, randomUUID())
    await mkdir(folder, { recursive: true })
    return this.#use(new Store(folder, fileKey(path), undefined, this))
  }

  /** The latest store still valid for the file's stamp `now` and the case `fingerprint`. A partial
   *  store goes to one reader at a time. */
  async find(path: string, now: Stamp, fingerprint: string): Promise<Store | undefined> {
    await this.#swept
    const store = this.#latest.get(fileKey(path))
    const manifest = store?.manifest
    if (
      !store ||
      !manifest ||
      (!same(manifest.stamp, now) &&
        (manifest.complete || manifest.stamp.file !== now.file || now.size < manifest.read)) ||
      manifest.fingerprint !== fingerprint ||
      (!manifest.complete && this.#using.has(store))
    )
      return undefined
    return this.#use(store)
  }

  async discard(store: Store): Promise<void> {
    if (this.#latest.get(store.key) === store) this.#latest.delete(store.key)
    await this.release(store)
  }

  /** Marks a committed store as its file's latest, and removes the one it replaces. */
  async finished(store: Store): Promise<void> {
    const before = this.#latest.get(store.key)
    this.#latest.set(store.key, store)
    if (before && before !== store && !this.#using.has(before)) await before.close(true)
  }

  /** Releases one reader. With none left the store closes, and is removed if uncommitted or
   *  superseded. */
  async release(store: Store): Promise<void> {
    const readers = (this.#using.get(store) ?? 1) - 1
    if (readers > 0) {
      this.#using.set(store, readers)
      return
    }
    this.#using.delete(store)
    await store.close(!store.manifest || this.#latest.get(store.key) !== store)
  }
}
