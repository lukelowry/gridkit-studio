import { type Id, type LivePublished, type LiveUpdate, Patch, TileWriter } from 'latkit'

import { randomUUID } from '../../platform/crypto.js'
import { mkdir, readFile, rename, rm, writeFile } from '../../platform/files.js'
import { dirname, join } from '../../platform/path.js'
import type { RecordingRequest } from '../../protocol/data.js'
import { pack } from '../../protocol/feed.js'
import type { FrameBlock } from './store.js'

/** One on-demand Latkit recording shared by the Network, plots and exports. */
export class Recording {
  readonly folder: string
  readonly #names = new Set<string>()
  #writer?: TileWriter
  #published?: LivePublished
  #collect?: (update: LiveUpdate) => void
  #unsubscribe?: () => void
  #first = 0
  #finished = false
  #queue: Promise<unknown> = Promise.resolve()
  constructor(
    parent: string,
    readonly table: string,
    readonly field: string,
    readonly ids: readonly Id[],
    readonly batch: (first: number, limit: number) => Promise<FrameBlock>,
  ) {
    this.folder = join(parent, 'tiles-' + randomUUID())
  }
  async read(name: string, signal?: AbortSignal) {
    if (!this.#names.has(name)) throw Error('Unknown recording file.')
    return readFile(join(this.folder, name), { signal })
  }
  async #create() {
    const put = async (name: string, bytes: Uint8Array) => {
      const path = join(this.folder, name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, bytes)
      this.#names.add(name)
    }
    const publish = async (name: string, bytes: Uint8Array) => {
      const path = join(this.folder, name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path + '.part', bytes)
      await rename(path + '.part', path)
      this.#names.add(name)
    }
    const base = new Patch('results')
      .axis('time', 's')
      .replace(this.table, this.ids, { series: Float32Array.from(this.ids, (_, i) => i) })
    return TileWriter.create(base.toBytes(), {
      store: { put, publish, read: async (name) => new Blob([await this.read(name)]) },
      // Wide fields need room for a full span at every summary level, even at the minimum chunk.
      maxPendingBytes: Math.max(16 << 20, this.ids.length * 512),
    })
  }
  sync(limit: number, finished: boolean, cursor: RecordingRequest['cursor'], signal: AbortSignal) {
    const next = this.#queue.then(async () => {
      signal.throwIfAborted()
      if (this.#finished) return 'archive' as const
      const writer = (this.#writer ??= await this.#create())
      // Archiving continues between reads. A reader needs the latest cumulative publication
      // before more frames arrive so it can release entries within the same budget as the writer.
      if (finished) {
        this.#unsubscribe?.()
        this.#unsubscribe = undefined
      } else {
        this.#unsubscribe ??= writer.on('update', (update) => {
          if (update.kind === 'published') this.#published = update
          this.#collect?.(update)
        })
      }
      let send =
        !finished &&
        cursor?.recording === writer.cursor.recording &&
        cursor.seq === String(writer.cursor.seq)
      const updates: LiveUpdate[] = send && this.#published ? [this.#published] : []
      let bytes = 0
      this.#collect = (u) => {
        if (!send) return
        if (u.kind === 'frames') bytes += u.bytes.byteLength
        if (bytes > 4 << 20 || updates.length >= 128) {
          send = false
          updates.length = 0
        } else updates.push(u)
      }
      try {
        while (this.#first < limit) {
          signal.throwIfAborted()
          const { at, values } = await this.batch(this.#first, limit)
          const visual = new Float32Array(values)
          for (let i = 0; i < visual.length; i++) if (!Number.isFinite(visual[i])) visual[i] = NaN
          await writer.append(new Patch().append(this.table, at, { [this.field]: visual }))
          this.#first += at.length
        }
        if (finished) {
          await writer.finish()
          this.#finished = true
          return 'archive' as const
        }
        if (!send) await writer.checkpoint()
        return send ? updates.map(pack) : ('checkpoint' as const)
      } finally {
        this.#collect = undefined
        if (this.#finished) {
          this.#writer = undefined
          await writer.destroy()
        }
      }
    })
    this.#queue = next.catch(() => {})
    return next
  }
  async destroy() {
    await this.#queue
    this.#unsubscribe?.()
    await this.#writer?.destroy()
    await rm(this.folder, { recursive: true, force: true })
  }
}
