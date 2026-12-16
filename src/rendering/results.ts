import { type Id, type LiveTiles, Tiles } from 'latkit'

import { unpack } from '../protocol/feed.js'
import type { Results } from '../protocol/simulation.js'
import { bridge } from '../webview/bridge.js'
import { loadLatkit } from './load.js'

const root = 'https://recording.invalid/'
const key = (table: string, field: string, id?: Id) => JSON.stringify([table, field, id])
type Progress = Pick<Results, 'frames' | 'growing'>
interface Entry {
  tiles?: Tiles
  live?: LiveTiles
  loaded?: Progress
  wanted: Progress
  pending?: Promise<Tiles>
}

const matches = (a: Progress | undefined, b: Progress) =>
  a?.frames === b.frames && a.growing === b.growing

export class ResultTiles {
  readonly #entries = new Map<string, Entry>()
  readonly #lifetime = new AbortController()
  constructor(readonly results: string) {}
  source = (table: string, field: string, id?: Id) =>
    this.#entries.get(key(table, field, id))?.tiles
  async field(progress: Progress, table: string, field: string, id?: Id) {
    const name = key(table, field, id)
    const entry: Entry = this.#entries.get(name) ?? { wanted: progress }
    this.#entries.set(name, entry)
    this.#lifetime.signal.throwIfAborted()
    if (entry.wanted.growing && (!progress.growing || progress.frames >= entry.wanted.frames))
      entry.wanted = progress
    if (entry.pending) return entry.pending
    if (entry.tiles && matches(entry.loaded, entry.wanted)) return entry.tiles
    const request = { results: this.results, table, field, id }
    const { signal } = this.#lifetime
    // Only the newest progress matters. Each read resumes at the last applied cursor.
    const sync = async () => {
      await loadLatkit()
      signal.throwIfAborted()
      const fetch = async (url: string) => {
        if (!url.startsWith(root)) throw Error('Unexpected tile URL.')
        return bridge.request('tile', { ...request, file: url.slice(root.length) }, signal)
      }
      while (!matches(entry.loaded, entry.wanted)) {
        const target = entry.wanted
        const cursor = entry.live?.cursor
        const updates = await bridge.request(
          'recording',
          {
            ...request,
            cursor: cursor && { recording: cursor.recording, seq: String(cursor.seq) },
          },
          signal,
        )
        signal.throwIfAborted()
        if (Array.isArray(updates)) {
          if (!entry.live) throw Error('Missing live recording.')
          for (const packet of updates) await entry.live.apply(unpack(packet))
        } else if (updates === 'checkpoint') {
          const next = await Tiles.live(this.results + name, root + 'live.json', { signal, fetch })
          if (signal.aborted) {
            next.destroy()
            signal.throwIfAborted()
          }
          entry.live?.destroy()
          entry.live = next
          entry.tiles = next
        } else {
          entry.live?.destroy()
          entry.live = undefined
          entry.tiles = new Tiles(this.results + name, root + 'frames.json', { fetch })
        }
        entry.loaded = target
      }
      return entry.tiles!
    }
    entry.pending = sync()
    try {
      return await entry.pending
    } finally {
      entry.pending = undefined
    }
  }
  clear() {
    this.#lifetime.abort()
    for (const entry of this.#entries.values()) entry.live?.destroy()
    this.#entries.clear()
  }
}
