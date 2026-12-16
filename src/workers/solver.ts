/** GridKit WASM. Only prepared inputs and explicit monitor outputs enter its filesystem. */
import { readFile } from '../platform/files.js'
import { cleanLog, loadFactory, outputFile } from '../platform/solver.js'
import { finish, port, workerData } from '../platform/worker.js'
import { PROGRAM } from '../protocol/simulation.js'
import { solverLog } from '../solver/log.js'
import type { WasmEvent, WasmInput } from '../solver/wasm.js'

interface Stream {
  flags: number
  position: number
  seekable: boolean
  hostFd?: number
}
interface GridKitModule {
  FS: {
    mkdirTree(path: string): void
    writeFile(path: string, bytes: string | Uint8Array): void
    chdir(path: string): void
    makedev(major: number, minor: number): number
    registerDevice(
      device: number,
      operations: {
        open(stream: Stream): void
        close(stream: Stream): void
        write(
          stream: Stream,
          bytes: Uint8Array,
          offset: number,
          length: number,
          position: number,
        ): number
        read(
          stream: Stream,
          bytes: Uint8Array,
          offset: number,
          length: number,
          position: number,
        ): number
        llseek(stream: Stream, offset: number, whence: number): number
      },
    ): void
    mkdev(path: string, device: number): void
  }
  callMain(args: string[]): number
}
type Factory = (options: {
  locateFile(name: string): string
  quit(status: number, error: unknown): never
  print(text: string): void
  printErr(text: string): void
  instantiateWasm(
    imports: WebAssembly.Imports,
    done: (instance: WebAssembly.Instance) => void,
  ): object
}) => Promise<GridKitModule>

const { text, inputs, output, virtual, module, wasm, stop } = workerData as WasmInput
const send = (event: WasmEvent) => port.postMessage(event)
const files: Awaited<ReturnType<typeof outputFile>>[] = []
const logger = solverLog((line) => send({ kind: 'log', line }))
/** Throws once the run is asked to stop. Thrown from a write or print, it unwinds `callMain`, and
 *  the files close as the worker exits. */
const checkStop = () => {
  if (stop && Atomics.load(stop, 0)) throw new Error('GridKit was stopped.')
}
const log = (text: string) => {
  checkStop()
  logger.line(cleanLog(text))
}

try {
  const compiled = await WebAssembly.compile(wasm)
  const create = (await loadFactory(module)) as Factory
  const gridkit = await create({
    locateFile: (name) => name,
    quit: (_status, error) => {
      throw error
    },
    print: log,
    printErr: log,
    instantiateWasm: (imports, done) => {
      done(new WebAssembly.Instance(compiled, imports))
      return {}
    },
  })
  const { FS } = gridkit
  FS.mkdirTree('/run/input')
  FS.mkdirTree('/run/output')
  FS.chdir('/run')
  for (const { path, source } of inputs) {
    checkStop()
    FS.writeFile(path, await readFile(source))
  }
  const device = FS.makedev(64, 1)
  const disk = await outputFile(output)
  files.push(disk)
  FS.registerDevice(device, {
    open(stream) {
      const writing = (stream.flags & 3) !== 0
      stream.hostFd = disk.open(writing)
      if (writing) send({ kind: 'output' })
      stream.seekable = true
    },
    close(stream) {
      if (stream.hostFd !== undefined) {
        disk.close(stream.hostFd)
      }
    },
    write(stream, bytes, offset, length, position) {
      checkStop()
      let written = 0
      while (written < length) {
        const count = disk.write(
          stream.hostFd!,
          bytes,
          offset + written,
          length - written,
          position + written,
        )
        if (!count) throw new Error('GridKit output write made no progress.')
        written += count
      }
      return written
    },
    read: (stream, bytes, offset, length, position) =>
      disk.read(stream.hostFd!, bytes, offset, length, position),
    llseek: (stream, offset, whence) => {
      checkStop()
      return offset + (whence === 1 ? stream.position : whence === 2 ? disk.size() : 0)
    },
  })
  FS.mkdev(virtual, device)
  FS.writeFile('/run/study.json', text)
  let status: number
  try {
    status = gridkit.callMain(['/run/study.json'])
  } catch (error) {
    if (typeof (error as { status?: unknown })?.status !== 'number') throw error
    status = (error as { status: number }).status
  }
  send({
    kind: 'exit',
    status,
    ...(status && { message: logger.failure || `${PROGRAM} exited with code ${status}.` }),
  })
} catch (error) {
  send({
    kind: 'exit',
    status: 1,
    message: logger.failure || (error instanceof Error ? error.message : String(error)),
  })
} finally {
  logger.flush()
  for (const file of files) file.dispose()
  finish()
}
