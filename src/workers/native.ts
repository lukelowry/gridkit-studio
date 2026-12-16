import { load } from 'latkit'

import { readFile } from '../platform/files.js'
import { browser } from '../platform/host.js'
import { dirname, join } from '../platform/path.js'

let loading: Promise<void> | undefined

/** Compiles latkit's module from `wasmPath` once per worker. A failed load is retried on the next
 *  call. Both hosts compile the jobs module for TileWriter. */
export function loadNative(wasmPath: string): Promise<void> {
  return (loading ??= (async () => {
    const beside = (file: string) => readFile(join(dirname(wasmPath), file))
    const wasm = await WebAssembly.compile(await readFile(wasmPath))
    const assets = browser
      ? {
          jobs: await WebAssembly.compile(await beside('latkit_jobs_bg.wasm')),
          worker: await beside('latkit-worker.js').then((source) => {
            const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
            return () => new globalThis.Worker(url)
          }),
        }
      : { jobs: await WebAssembly.compile(await beside('latkit_jobs_bg.wasm')) }
    await load({ wasm, ...assets })
  })().catch((error: unknown) => {
    loading = undefined
    throw error
  }))
}
