/** Runs GridKit on a solver file in its folder, as a shell would, and reads the output live. */

import type { Case } from '../model/case.js'
import { randomUUID } from '../platform/crypto.js'
import { mkdir, rename, rm, writeFile } from '../platform/files.js'
import { lockOutput } from '../platform/host.js'
import { basename, dirname } from '../platform/path.js'
import { checkOutput } from '../platform/solver.js'
import type { RunRequest, WasmAssets } from '../protocol/simulation.js'
import { ResultsFile } from './results/file.js'
import { fileKey } from './results/stamp.js'
import type { Stores } from './results/store.js'
import { type Launch, launch, runtimeOf } from './runtime.js'
import { stageSolver } from './stage.js'
import { launchWasm, prepareWasm } from './wasm.js'

interface RunContext extends Launch {
  readonly wasm?: WasmAssets
  /** Called as soon as reading starts, so views can request frames as the file fills. */
  readonly reading: (file: ResultsFile) => void
  readonly progress: () => Promise<void> | void
}

const writers = new Map<string, Promise<void>>()

/** Waits for earlier runs writing `path`, which would overwrite each other. Returns the function
 *  that ends this run's turn. */
export async function turn(path: string, signal: AbortSignal): Promise<() => void> {
  const key = fileKey(path)
  const before = writers.get(key)
  let end!: () => void
  const mine = new Promise<void>((resolve) => (end = resolve))
  // The next run waits for this one and every earlier one, even if this one ends first.
  const queue = before ? before.then(() => mine) : mine
  writers.set(key, queue)
  void queue.then(() => {
    if (writers.get(key) === queue) writers.delete(key)
  })
  if (before)
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason)
        if (signal.aborted) return abort()
        signal.addEventListener('abort', abort, { once: true })
        void before.then(() => {
          signal.removeEventListener('abort', abort)
          resolve()
        })
      })
    } catch (error) {
      end()
      throw error
    }
  return end
}

/** Runs `request` on `kase`. Retiring the results file it reads stops the run. */
export async function simulate(
  kase: Case,
  request: RunRequest,
  stores: Stores,
  context: RunContext,
): Promise<ResultsFile> {
  const { solver, output, gridkit, tmax } = request
  // Resolve the runtime before touching anything, so a run that cannot start leaves the previous
  // output intact.
  context.signal.throwIfAborted()
  const selected = await runtimeOf(gridkit)
  const runtime =
    selected.kind === 'wasm' ? { ...selected, assets: await prepareWasm(context.wasm) } : selected
  context.signal.throwIfAborted()
  const end = await turn(output, context.signal)
  const draft = output + '.' + randomUUID() + '.part'
  const staged = solver + '.' + randomUUID() + '.json'
  let unlock: (() => void) | undefined
  try {
    unlock = await lockOutput(output, context.signal)
    // GridKit does not create its output folder.
    await mkdir(dirname(output), { recursive: true })
    await checkOutput(output, [solver, ...Object.values(request.inputs)])
    if (runtime.kind !== 'wasm')
      await writeFile(staged, stageSolver(request.text, draft, request.inputs))
    const file = new ResultsFile(kase, await stores.create(output), {
      revision: request,
      binary: request.format === 'binary',
      path: output,
      solver,
      span: [0, tmax],
    })
    context.reading(file)
    const process =
      runtime.kind === 'wasm'
        ? launchWasm(
            { text: request.text, inputs: request.inputs, output: draft },
            runtime.assets,
            context,
          )
        : launch(runtime, staged, context)
    try {
      // WASM opens its device after loading the inputs. Wait for it before polling the file.
      if ('started' in process) await process.started
      // A stopped run's output is still read to the end. Only retiring the results stops reading.
      await file.use(undefined, (signal) =>
        file.ingest(signal, process.writer, context.progress, draft),
      )
      await process.done
      if (!file.progress.frames)
        throw new Error(`${runtime.program} wrote no samples to ${basename(output)}.`)
      context.signal.throwIfAborted()
      await rename(draft, output)
      await file.published()
      return file
    } catch (error) {
      context.signal.throwIfAborted()
      // A native error is more useful than the missing file it caused.
      if (process.writer() !== 'writing') await process.done
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new Error(`${runtime.program} wrote no ${basename(output)}.`)
      throw error
    } finally {
      await process.stop()
      await process.done.catch(() => {})
    }
  } finally {
    await Promise.allSettled([
      rm(draft, { force: true }),
      ...(runtime.kind !== 'wasm' ? [rm(staged, { force: true })] : []),
    ])
    unlock?.()
    end()
  }
}
