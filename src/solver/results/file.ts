/** Results stay on disk. Requests read bounded windows by recorded time. */
import type { Id } from 'latkit'

import type { Case } from '../../library/case.js'
import { chunks } from '../../platform/bytes.js'
import { randomUUID } from '../../platform/crypto.js'
import { type FileHandle, mkdir, open, rename, rm } from '../../platform/files.js'
import { basename, dirname, join } from '../../platform/path.js'
import {
  type ExactSample,
  type ExactSampleRequest,
  PAGE_BYTES,
  type RecordingRequest,
  type TileRequest,
  type TimeRange,
} from '../../protocol/data.js'
import { sameField } from '../../protocol/document.js'
import { message, problem } from '../../protocol/errors.js'
import {
  type ResultsLayout,
  type ResultsProgress,
  type Revision,
  revisionOf,
} from '../../protocol/messages.js'
import { longReading } from './csv.js'
import {
  type Decoded,
  type Field,
  type Layout,
  layoutFrom,
  readResults,
  recordedFields,
} from './decode.js'
import { follow, type Writer } from './follow.js'
import { SEGMENT_BYTES } from './limits.js'
import { Recording } from './recording.js'
import { same, type Stamp, stampAt } from './stamp.js'
import { fileKey, lost, type RawIndex, type Store } from './store.js'
export const closed = () => problem('results-closed', 'These results are closed.')
export interface Reading {
  readonly revision: Revision
  readonly path: string
  readonly binary?: boolean
  readonly solver?: string
  readonly span?: TimeRange
}
function lowerBound(count: number, predicate: (index: number) => boolean): number {
  let lo = 0
  let hi = count
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (predicate(mid)) hi = mid
    else lo = mid + 1
  }
  return lo
}

async function fill(
  file: FileHandle,
  bytes: Uint8Array,
  length: number,
  position: number,
): Promise<number> {
  let read = 0
  while (read < length) {
    const { bytesRead } = await file.read(bytes, read, length - read, position + read)
    if (!bytesRead) break
    read += bytesRead
  }
  return read
}

/** Compares four bytes at a time, so both arrays must start at offset 0 of their buffers. */
function sameBytes(a: Uint8Array, b: Uint8Array, length: number): boolean {
  const words = length >> 2
  const x = new Int32Array(a.buffer, a.byteOffset, words)
  const y = new Int32Array(b.buffer, b.byteOffset, words)
  for (let i = 0; i < words; i++) if (x[i] !== y[i]) return false
  for (let i = words << 2; i < length; i++) if (a[i] !== b[i]) return false
  return true
}

export class ResultsFile {
  #layout: ResultsLayout
  /** `domains` is always present, and empty until the first frame. */
  readonly #progress: { -readonly [K in keyof ResultsProgress]: ResultsProgress[K] } & {
    domains: NonNullable<ResultsProgress['domains']>
  }
  readonly #decode: Layout = {}
  readonly #readers = new Map<AbortController, Promise<void>>()
  #places: ReadonlyMap<Id, number>[] = []
  #allPlaces: (readonly number[])[] = []
  #opened?: Stamp
  #stamp?: Stamp
  #read = 0
  /** Whether the store's frames match exactly the bytes kept, between samples in a long layout. */
  #resumable = true
  readonly #recordings = new Map<string, Recording>()
  #binary: boolean
  #retired = false
  constructor(
    readonly kase: Case,
    readonly store: Store,
    { revision, path, solver, span, binary = false }: Reading,
  ) {
    this.#binary = binary
    this.#layout = {
      revision: revisionOf(revision),
      fingerprint: kase.version,
      name: basename(path),
      path,
      outputs: [],
      ...(solver && { solver }),
      ...(span && { span }),
    }
    this.#progress = { frames: 0, domain: [0, 0], domains: {}, growing: false }
  }
  /** Throws `lost` when the store is empty or damaged. */
  static async stored(kase: Case, store: Store, reading: Reading): Promise<ResultsFile> {
    const resume = await store.restore()
    const manifest = store.manifest
    const file = new ResultsFile(kase, store, reading)
    if (!resume || !manifest) throw lost(`Studio kept nothing of ${file.#layout.name}.`)
    try {
      Object.assign(file.#decode, layoutFrom(resume.header, kase))
      if (manifest.long) file.#decode.long = longReading(manifest.long, resume.header.slice(1))
      file.#learned()
    } catch (error) {
      throw lost(`GridKit Studio's copy of ${file.#layout.name} is damaged.`, error)
    }
    Object.assign(file.#progress, {
      frames: manifest.frames,
      domain: manifest.domain,
      domains: manifest.domains,
    })
    file.#opened = manifest.stamp
    if (manifest.complete) file.#stamp = manifest.stamp
    file.#read = manifest.read
    return file
  }
  get layout(): ResultsLayout {
    return this.#layout
  }
  get progress(): ResultsProgress {
    return this.#progress
  }
  get fields(): readonly Field[] {
    return this.#decode.read?.fields ?? []
  }
  get bytes(): number {
    return this.store.bytes
  }
  of(path: string): boolean {
    return fileKey(path) === this.store.key
  }
  current(now: Stamp | undefined): boolean {
    return this.#progress.growing ? now?.file === this.#opened?.file : same(now, this.#stamp)
  }
  async use<R>(
    signal: AbortSignal | undefined,
    read: (signal: AbortSignal) => Promise<R>,
  ): Promise<R> {
    signal?.throwIfAborted()
    if (this.#retired) throw closed()
    const controller = new AbortController()
    let done!: () => void
    this.#readers.set(controller, new Promise<void>((resolve) => (done = resolve)))
    try {
      return await read(signal ? AbortSignal.any([signal, controller.signal]) : controller.signal)
    } finally {
      this.#readers.delete(controller)
      done()
    }
  }
  /** After a read that stopped early, accepts the file's current stamp as read. */
  async settle(): Promise<void> {
    if (this.#stamp || this.#progress.growing || !this.#opened) return
    const now = await stampAt(this.#layout.path).catch(() => undefined)
    if (now?.file === this.#opened.file) this.#stamp = now
  }
  async retire(): Promise<void> {
    this.#retired = true
    const readers = [...this.#readers]
    for (const [controller] of readers) controller.abort(closed())
    await Promise.all(readers.map(([, done]) => done))
    await Promise.all([...this.#recordings.values()].map((source) => source.destroy()))
    this.#recordings.clear()
  }
  /** Throws `lost` unless the file still starts with the bytes the store kept. */
  async #verifyPrefix(signal: AbortSignal): Promise<void> {
    const changed = () =>
      lost(`${this.#layout.name} changed in what Studio kept of it, so it is read again.`)
    const original = await open(this.#layout.path, 'r')
    let cached: FileHandle | undefined
    try {
      cached = await open(join(this.store.folder, 'source.bin'), 'r')
      const a = new Uint8Array(SEGMENT_BYTES)
      const b = new Uint8Array(SEGMENT_BYTES)
      for (let at = 0; at < this.#read;) {
        signal.throwIfAborted()
        const length = Math.min(a.length, this.#read - at)
        const [x, y] = await Promise.all([
          fill(original, a, length, at),
          fill(cached, b, length, at),
        ])
        if (x !== length || y !== length || !sameBytes(a, b, length)) throw changed()
        at += length
      }
    } finally {
      await Promise.allSettled([original.close(), cached?.close()])
    }
  }
  /** Reads the file from where the store left off until `writer` is done, and checkpoints once when
   *  the read ends. If the window closes first, the store has no manifest and is read again. */
  async ingest(
    signal: AbortSignal,
    writer: () => Writer,
    progress: () => Promise<void> | void,
    source = this.#layout.path,
  ): Promise<void> {
    this.#progress.growing = true
    try {
      if (this.#read) await this.#verifyPrefix(signal)
      for await (const piece of follow(
        source,
        signal,
        writer,
        undefined,
        this.#read ? { offset: this.#read, stamp: this.#opened! } : undefined,
        this.#binary ? () => this.#decode.header?.length ?? 0 : undefined,
      )) {
        if (piece.kind === 'header') {
          this.#opened = piece.stamp
          await readResults(
            chunks([piece.bytes]),
            this.kase,
            { signal, publish: () => {} },
            this.#decode,
          )
          // A long layout learns its fields from its first sample instead.
          if (this.#decode.read) this.#learned()
          await this.store.writeSource(piece.bytes, this.#read)
          this.#read += piece.bytes.length
        } else if (piece.kind === 'segment') {
          await this.#take(signal, piece.bytes)
          await progress()
        } else {
          // A long layout's pending sample is complete once the writer is done.
          if (this.#decode.long && writer() === 'done') await this.#take(signal)
          this.#stamp = piece.stamp
        }
      }
      await this.#checkpoint()
    } catch (error) {
      if (!signal.aborted) this.#progress.error = message(error)
      // Checkpoint what was kept anyway.
      await this.#checkpoint().catch(() => {})
      throw error
    } finally {
      this.#progress.growing = false
    }
  }
  /** Stores a segment of whole rows, or with no `bytes`, a long layout's final sample. Frames are
   *  decoded before anything is stored, so a bad segment leaves the store unchanged. */
  async #take(signal: AbortSignal, bytes?: Uint8Array): Promise<void> {
    const decoded: Decoded[] = []
    await readResults(
      chunks(bytes ? [bytes] : []),
      this.kase,
      {
        signal,
        binary: this.#binary,
        first: this.#progress.frames,
        final: !bytes,
        publish: (frames) => void decoded.push(frames),
      },
      this.#decode,
    )
    this.#resumable = false
    for (const frames of decoded) await this.#add(frames)
    if (bytes) {
      await this.store.writeSource(bytes, this.#read)
      this.#read += bytes.length
    }
    const long = this.#decode.long
    this.#resumable = !long || (long.sample < 0 && !long.pending)
  }
  #learned(): void {
    this.#layout = { ...this.#layout, outputs: recordedFields(this.fields) }
    this.store.shape(this.fields.map((field) => field.ids.length))
    this.#places = this.fields.map((field) => new Map(field.ids.map((id, place) => [id, place])))
    this.#allPlaces = this.fields.map((field) => Array.from(field.ids, (_, place) => place))
  }
  async #add(frames: Decoded): Promise<void> {
    if (!frames.count) return
    if (!this.#places.length) this.#learned()
    const progress = this.#progress
    if (
      frames.firstFrame !== progress.frames ||
      frames.coordinates[0]! < (progress.frames ? progress.domain[1] : -Infinity)
    )
      throw new Error('Result times must be nondecreasing.')
    await this.store.writeRaw(frames.firstFrame, frames.coordinates, frames.values)
    this.fields.forEach((field, f) => {
      const ranges = (progress.domains[field.table] ??= {})
      let [min, max] = ranges[field.field] ?? [Infinity, -Infinity]
      for (const value of frames.values[f]!)
        if (Number.isFinite(value)) {
          min = Math.min(min, value)
          max = Math.max(max, value)
        }
      if (min <= max) ranges[field.field] = [min, max]
    })
    progress.domain = [
      progress.frames ? progress.domain[0] : frames.coordinates[0]!,
      frames.coordinates.at(-1)!,
    ]
    progress.frames += frames.count
  }
  /** Writes the manifest unless current: complete, or partial when a later read can resume. */
  async #checkpoint(): Promise<void> {
    if (!this.#decode.header || !this.#opened) return
    const complete = !!this.#stamp
    if (!(complete || this.#resumable)) return
    const manifest = this.store.manifest
    if (
      manifest?.read === this.#read &&
      manifest.complete === complete &&
      same(manifest.stamp, this.#stamp)
    )
      return
    const long = this.#decode.long
    await this.store.checkpoint({
      path: this.#layout.path,
      stamp: this.#stamp ?? this.#opened,
      read: this.#read,
      fingerprint: this.kase.version,
      header: this.#decode.header,
      ...(long && { long: long.columns }),
      frames: this.#progress.frames,
      domain: this.#progress.domain,
      domains: this.#progress.domains,
      complete,
    })
  }
  async #bound(at: number, strict: boolean, frames = this.#progress.frames): Promise<number> {
    const blocks = this.store.raw
    const index = lowerBound(blocks.length, (i) =>
      strict ? blocks[i]!.end > at : blocks[i]!.end >= at,
    )
    const block = blocks[index]
    if (!block || block.first >= frames) return frames
    const times = await this.store.times(block, 0, Math.min(block.count, frames - block.first))
    return (
      block.first + lowerBound(times.length, (i) => (strict ? times[i]! > at : times[i]! >= at))
    )
  }
  #rawAt(frame: number): RawIndex {
    const blocks = this.store.raw
    const index = lowerBound(blocks.length, (i) => blocks[i]!.first + blocks[i]!.count > frame)
    const block = blocks[index]
    if (!block || block.first > frame)
      throw lost(`What Studio kept of ${this.#layout.name} lacks a block of its frames.`)
    return block
  }
  async #time(frame: number): Promise<number> {
    const block = this.#rawAt(frame)
    return (await this.store.times(block, frame - block.first, 1))[0]!
  }
  async step(at: number, direction: -1 | 1): Promise<number> {
    if (!Number.isFinite(at)) throw new Error('Invalid sample time.')
    if (!this.#progress.frames) return 0
    const frame =
      direction > 0
        ? Math.min(this.#progress.frames - 1, await this.#bound(at, true))
        : Math.max(0, (await this.#bound(at, false)) - 1)
    return this.#time(frame)
  }
  async sample(request: ExactSampleRequest, signal: AbortSignal): Promise<ExactSample> {
    if (!Number.isFinite(request.at)) throw new Error('Invalid sample time.')
    const field = this.fields.findIndex((item) => sameField(item, request))
    const place = this.#places[field]?.get(request.id)
    if (place === undefined || !this.#progress.frames) return { at: request.at, value: null }
    const frame = (await this.#bound(request.at, true)) - 1
    signal.throwIfAborted()
    if (frame < 0) return { at: request.at, value: null }
    const block = this.#rawAt(frame)
    const raw = await this.store.readRaw(block, field, [place], frame - block.first, 1)
    signal.throwIfAborted()
    return { at: raw.at[0]!, value: Number.isFinite(raw.values[0]) ? raw.values[0]! : null }
  }
  #rows(
    table: string,
    field: string,
    id?: Id,
  ): { field: number; ids: readonly Id[]; places: readonly number[] } {
    const index = this.fields.findIndex((item) => item.table === table && item.field === field)
    if (index < 0) throw new Error('The requested field was not recorded.')
    if (id === undefined)
      return { field: index, ids: this.fields[index]!.ids, places: this.#allPlaces[index]! }
    const place = this.#places[index]!.get(id)
    if (place === undefined) throw new Error('The requested identity was not recorded.')
    return { field: index, ids: [id], places: [place] }
  }
  async published() {
    this.#stamp = await stampAt(this.#layout.path)
    await this.#checkpoint()
  }

  #recording({ table, field, id }: RecordingRequest) {
    const key = JSON.stringify([table, field, id])
    let source = this.#recordings.get(key)
    if (!source) {
      const rows = this.#rows(table, field, id)
      source = new Recording(this.store.folder, table, field, rows.ids, async (first, limit) => {
        const block = this.#rawAt(first)
        const count = Math.min(
          limit - first,
          block.first + block.count - first,
          Math.max(1, Math.floor(PAGE_BYTES / (8 * (1 + rows.places.length)))),
        )
        return this.store.readRaw(block, rows.field, rows.places, first - block.first, count)
      })
      this.#recordings.set(key, source)
    }
    return source
  }
  async recording(request: RecordingRequest, signal: AbortSignal) {
    return this.#recording(request).sync(
      this.progress.frames,
      !this.progress.growing,
      request.cursor,
      signal,
    )
  }
  async tile(request: TileRequest, signal: AbortSignal) {
    return this.#recording(request).read(request.file, signal)
  }

  async exportCsv(path: string): Promise<void> {
    if (this.of(path)) throw new Error('Choose a different file from the open results.')
    if (!this.#read) throw new Error('No results have been read yet.')
    const size = this.#read
    const source = await open(join(this.store.folder, 'source.bin'), 'r')
    const draft = `${path}.${randomUUID().slice(0, 8)}.part`
    try {
      await mkdir(dirname(path), { recursive: true })
      const target = await open(draft, 'w')
      try {
        const bytes = new Uint8Array(1 << 20)
        let outputAt = 0
        const write = async (data: Uint8Array) => {
          for (let pos = 0; pos < data.length;) {
            const next = await target.write(data, pos, data.length - pos, outputAt)
            if (!next.bytesWritten) throw Error('Export write made no progress.')
            pos += next.bytesWritten
            outputAt += next.bytesWritten
          }
        }
        if (this.#binary) {
          const header = this.#decode.header!
          const encode = new TextEncoder()
          await write(
            encode.encode(
              header.map((name) => '"' + name.replaceAll('"', '""') + '"').join(',') + '\n',
            ),
          )
          const width = header.length
          const length = this.#progress.frames * 8 * width
          const block = new Uint8Array(
            Math.max(1, Math.floor(bytes.length / (8 * width))) * 8 * width,
          )
          for (let at = 0; at < length; at += block.length) {
            const count = Math.min(block.length, length - at)
            if ((await fill(source, block, count, size - length + at)) !== count)
              throw Error('Truncated binary results.')
            const data = new Float64Array(block.buffer, 0, count / 8)
            const lines = []
            for (let i = 0; i < data.length; i += width)
              lines.push(data.subarray(i, i + width).join(','))
            await write(encode.encode(lines.join('\n') + '\n'))
          }
        } else
          for (let at = 0; at < size;) {
            const { bytesRead } = await source.read(bytes, 0, Math.min(bytes.length, size - at), at)
            if (!bytesRead) throw new Error('The stored results are truncated.')
            await write(bytes.subarray(0, bytesRead))
            at += bytesRead
          }
        await target.sync()
      } finally {
        await target.close()
      }
      await rename(draft, path)
    } finally {
      await rm(draft, { force: true })
      await source.close()
    }
  }
}
