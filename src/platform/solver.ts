import { closeSync, mkdirSync, openSync, readSync, statSync, writeSync } from 'node:fs'
import { lstat, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

import { outputPath } from './host.js'

export const cleanLog = stripVTControlCharacters
export const loadFactory = async (path: string) => (await import(pathToFileURL(path).href)).default
export async function checkOutput(output: string, inputs: string[]) {
  // NTFS file IDs can differ only in bits lost by a JavaScript number.
  const target = await lstat(output, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!target) return
  if (!target.isFile()) throw Error('output_file must be a regular file.')
  for (const input of inputs) {
    if (/^[a-z][\w+.-]+:/i.test(input)) continue
    const source = await stat(input, { bigint: true })
    if (source.ino === target.ino && source.dev === target.dev)
      throw Error('output_file refers to an input.')
  }
}
export async function outputFile(path: string) {
  path = outputPath(path)
  const handles = new Set<number>()
  return {
    open(writing: boolean) {
      if (writing) mkdirSync(dirname(path), { recursive: true })
      const fd = openSync(path, writing ? 'w+' : 'r')
      handles.add(fd)
      return fd
    },
    close(fd: number) {
      if (handles.delete(fd)) closeSync(fd)
    },
    write: (fd: number, bytes: Uint8Array, offset: number, length: number, at: number) =>
      writeSync(fd, bytes, offset, length, at),
    read: (fd: number, bytes: Uint8Array, offset: number, length: number, at: number) =>
      readSync(fd, bytes, offset, length, at),
    size: () => statSync(path).size,
    dispose() {
      for (const fd of handles) closeSync(fd)
      handles.clear()
    },
  }
}
