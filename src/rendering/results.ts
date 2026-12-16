import { type Id, type LiveTiles, Tiles } from 'latkit'

import { unpack } from '../protocol/feed.js'
import type { Results } from '../protocol/simulation.js'
import { bridge } from '../webview/bridge.js'
import { loadLatkit } from './load.js'

const root = 'https://recording.invalid/'
const key = (table: string, field: string, id?: Id) => JSON.stringify([table, field, id])
type Entry = { tiles?: Tiles; live?: LiveTiles; version?: string; queue: Promise<unknown> }
export class ResultTiles {
  readonly #entries = new Map<string, Entry>()
  readonly #lifetime = new AbortController()
  constructor(readonly results: string) {}
  source = (table: string, field: string, id?: Id) =>
    this.#entries.get(key(table, field, id))?.tiles
  async field(
    progress: Pick<Results, 'frames' | 'growing'>,
    table: string,
    field: string,
    id?: Id,
  ) {
    const name = key(table, field, id)
    let entry = this.#entries.get(name)
    if (!entry) this.#entries.set(name, (entry = { queue: Promise.resolve() }))
    const request = { results: this.results, table, field, id }
    const { signal } = this.#lifetime
    const version = progress.frames + ':' + progress.growing
    const sync = async () => {
      signal.throwIfAborted()
      if (entry.tiles && entry.version === version) return entry.tiles
      await loadLatkit()
      const fetch = async (url: string) => {
        if (!url.startsWith(root)) throw Error('Unexpected tile URL.')
        return bridge.request('tile', { ...request, file: url.slice(root.length) }, signal)
      }
      const cursor = entry.live?.cursor
      const updates = await bridge.request(
        'recording',
        { ...request, cursor: cursor && { recording: cursor.recording, seq: String(cursor.seq) } },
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
      entry.version = version
      return entry.tiles!
    }
    const pending = entry.queue.then(sync)
    entry.queue = pending.catch(() => {})
    return pending
  }
  clear() {
    this.#lifetime.abort()
    for (const entry of this.#entries.values()) entry.live?.destroy()
    this.#entries.clear()
  }
}
