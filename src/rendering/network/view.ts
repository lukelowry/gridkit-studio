import type { Data } from 'latkit'

import type { Mappings } from '../../protocol/mappings.js'
import { revisionOf, type Summary } from '../../protocol/messages.js'
import { loadLatkit } from '../load.js'
import { NetworkData } from './data.js'
import { sceneFields } from './scene.js'

export interface LoadedCase {
  readonly data: Data
  readonly summary: Summary
  readonly mappings: Mappings
  readonly labels: boolean
}

/** Keep the previous revision visible until all the new scene's columns are ready. */
export class NetworkView {
  #current?: NetworkData
  #summary?: Summary
  #controller?: AbortController

  async prepare(
    summary: Summary,
    mappings: Mappings = {},
    labels = false,
  ): Promise<LoadedCase | undefined> {
    this.cancel()
    const { signal } = (this.#controller = new AbortController())
    let next: NetworkData | undefined
    try {
      await loadLatkit()
      signal.throwIfAborted()
      const previous = this.#summary
      const reuse =
        previous &&
        previous.uri === summary.uri &&
        previous.version === summary.version &&
        previous.fingerprint === summary.fingerprint
      next = reuse ? this.#current! : new NetworkData({ revision: revisionOf(summary) })
      await next.ensure(sceneFields(summary.definition, mappings, labels), signal)
      signal.throwIfAborted()
      if (next !== this.#current) this.#current?.destroy()
      this.#current = next
      this.#summary = summary
      return { data: next.data, summary, mappings, labels }
    } catch (error) {
      if (next !== this.#current) next?.destroy()
      if (!signal.aborted) throw error
      return undefined
    }
  }

  cancel() {
    this.#controller?.abort()
  }

  clear() {
    this.cancel()
    this.#current?.destroy()
    this.#current = undefined
    this.#summary = undefined
  }
}
