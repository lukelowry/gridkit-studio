/** Rewrite top-level paths in one pass. Keep numeric literals and all other solver options intact. */
import { applyEdits, type Edit, parseTree } from 'jsonc-parser'

export function stageSolver(text: string, output: string, inputs: Record<string, string>) {
  const edits: Edit[] = []
  const seen = new Set<string>()
  for (const property of parseTree(text)?.children ?? []) {
    const [key, value] = property.children ?? []
    const name = key?.value as string
    if (!name.endsWith('_file')) continue
    if (seen.has(name)) throw Error('Duplicate ' + name)
    seen.add(name)
    const path = name === 'output_file' ? output : inputs[name]
    if (!path || value?.type !== 'string') throw Error('Invalid ' + name)
    edits.push({ offset: value.offset, length: value.length, content: JSON.stringify(path) })
  }
  if (!seen.has('output_file')) throw Error('Missing output_file')
  return applyEdits(text, edits)
}
