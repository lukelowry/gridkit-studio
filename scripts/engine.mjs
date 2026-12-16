import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../vendor/engine/', import.meta.url))
export async function copySolver(destination) {
  const manifest = JSON.parse(
    await readFile(new URL('./engine.lock.json', import.meta.url), 'utf8'),
  )
  for (const [file, hash] of Object.entries(manifest.files)) {
    const source = resolve(root, file)
    if (
      createHash('sha256')
        .update(await readFile(source))
        .digest('hex') !== hash
    )
      throw new Error('GridKit checksum mismatch for ' + file)
    const target = resolve(destination, file)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target)
  }
  await writeFile(resolve(destination, 'build.json'), JSON.stringify(manifest, null, 2) + '\n')
}
