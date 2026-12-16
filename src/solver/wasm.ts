/** One isolated WASM worker per run. Output goes straight to disk, not through a message queue. */
import { readFile } from '../platform/files.js'
import { Worker } from '../platform/thread.js'
import type { RunRequest, WasmAssets } from '../protocol/simulation.js'
import type { SolverMessage } from './log.js'
import type { Launch } from './runtime.js'
import { stageSolver } from './stage.js'

export interface WasmInput {
  readonly text: string
  readonly inputs: { source: string; path: string }[]
  readonly output: string
  readonly virtual: string
  readonly module: string
  readonly wasm: Uint8Array<ArrayBuffer>
  /** Set to ask GridKit to stop. At its next write or print it unwinds, and the worker closes its
   *  files and exits. Undefined when memory cannot be shared with the worker. */
  readonly stop?: Int32Array<SharedArrayBuffer>
}

export type WasmEvent =
  | { readonly kind: 'output' }
  | { readonly kind: 'log'; readonly line: SolverMessage }
  | { readonly kind: 'exit'; readonly status: number; readonly message?: string }

const loaded = new Map<string, Promise<Uint8Array<ArrayBuffer>>>()

const STOP_MS = 5000

/** Cache bytes, not compiled modules: sharing modules across short-lived workers crashes
 *  Electron on Windows. Each solver worker owns its compiled code and memory. */
export async function prepareWasm(assets?: WasmAssets) {
  if (!assets) throw new Error('The included GridKit solver is missing.')
  const { worker, module, wasm: path } = assets
  let pending = loaded.get(path)
  if (!pending) {
    pending = readFile(path).then((bytes) => {
      if (!WebAssembly.validate(bytes)) throw new Error('The included GridKit solver is damaged.')
      return bytes
    })
    loaded.set(path, pending)
    void pending.catch(() => loaded.delete(path))
  }
  return { worker, module, wasm: await pending }
}

/** In a browser, memory can be shared only when the page is cross-origin isolated. */
const shared = () =>
  typeof SharedArrayBuffer === 'function' &&
  (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated !== false

export function launchWasm(
  request: Pick<RunRequest, 'text' | 'inputs' | 'output'>,
  assets: Awaited<ReturnType<typeof prepareWasm>>,
  { signal, log, lifecycle = () => {} }: Launch,
) {
  signal.throwIfAborted()
  const paths: Record<string, string> = {}
  const inputs = Object.entries(request.inputs).map(([key, source], i) => {
    const path = '/run/input/' + i + '.json'
    paths[key] = path
    return { path, source }
  })
  const virtual = '/run/output/monitor'
  const text = stageSolver(request.text, virtual, paths)
  const stopping = shared() ? new Int32Array(new SharedArrayBuffer(4)) : undefined
  const worker = new Worker(assets.worker, {
    execArgv: [],
    workerData: {
      text,
      inputs,
      virtual,
      output: request.output,
      module: assets.module,
      wasm: assets.wasm,
      ...(stopping && { stop: stopping }),
    } satisfies WasmInput,
  })
  let writer: 'writing' | 'done' | 'stopped' = 'writing'
  let ended: Extract<WasmEvent, { kind: 'exit' }> | undefined
  /** Whether GridKit has opened its output, and whether the worker has exited. */
  let writing = false
  let exited = false
  let opened!: () => void
  let refused!: (error: unknown) => void
  const started = new Promise<void>((resolve, reject) => {
    opened = resolve
    refused = reject
  })
  void started.catch(() => {})
  const exit = new Promise<void>((resolve) => worker.once('exit', () => resolve()))
  let stopped: Promise<void> | undefined
  /** Asks a writing GridKit to stop so the worker closes its files, else terminates it. */
  const stop = () =>
    (stopped ??= (async () => {
      if (exited) return
      if (stopping && writing) {
        Atomics.store(stopping, 0, 1)
        // GridKit may catch the unwind and keep computing without writing, so the wait is bounded.
        let timer: ReturnType<typeof setTimeout> | undefined
        const backstop = new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_MS)))
        await Promise.race([exit, backstop])
        clearTimeout(timer)
        if (!exited) await worker.terminate()
      } else await worker.terminate()
    })())
  const abort = () => {
    void stop()
  }
  const done = new Promise<void>((resolve, reject) => {
    worker.on('message', (event: WasmEvent) => {
      if (event.kind === 'log') log(event.line)
      else if (event.kind === 'output') {
        writing = true
        opened()
      } else ended = event
    })
    worker.once('error', reject)
    worker.once('exit', (code) => {
      exited = true
      if (signal.aborted) reject(signal.reason)
      else if (code !== 0 || !ended || ended.status !== 0)
        reject(
          new Error(
            ended?.message || `GridKit WebAssembly stopped (exit ${ended?.status ?? code}).`,
          ),
        )
      else {
        writer = 'done'
        resolve()
      }
    })
  }).finally(async () => {
    if (writer === 'writing') writer = 'stopped'
    signal.removeEventListener('abort', abort)
    await stop()
    lifecycle()
  })
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  void done.catch(() => {})
  void done.then(() => refused(new Error('GridKit wrote no output.')), refused)
  return { done, started, stop, writer: () => writer }
}
