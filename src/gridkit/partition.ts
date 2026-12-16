import { object } from './solver-file.js'
function list(value: unknown): unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw Error('Expected a list')
  return value
}

export function partition(root: unknown, buses: readonly number[]) {
  const byNumber = new Map<number, number>()
  buses.forEach((n, row) => {
    if (!Number.isSafeInteger(n) || n < 0 || byNumber.has(n))
      throw Error('Invalid or duplicate bus ' + n)
    byNumber.set(n, row)
  })
  const group = new Int32Array(buses.length).fill(-1)
  const shared = new Map<number, number[]>()
  const labels: string[] = []
  const stack = [{ value: root, prefix: '' }]
  while (stack.length) {
    const { value, prefix } = stack.pop()!
    const node = object(value)
    if (typeof node.name !== 'string' || !node.name) throw Error('Missing partition name')
    for (const k of Object.keys(node))
      if (!['name', 'internal', 'external', 'partitions'].includes(k))
        throw Error('Unknown partition key ' + k)
    const name = prefix + node.name
    const children = list(node.partitions)
    const inside = list(node.internal)
    const outside = list(node.external)
    if (children.length) {
      if (inside.length || outside.length) throw Error('Mixed lists in ' + name)
      for (let i = children.length - 1; i >= 0; --i)
        stack.push({ value: children[i], prefix: value === root ? '' : name + ' / ' })
      continue
    }
    const leaf = labels.push(name) - 1
    for (const items of [inside, outside])
      for (const n of items) {
        const row = typeof n === 'number' ? byNumber.get(n) : undefined
        if (row === undefined) throw Error('Unknown bus in ' + name)
        const members = shared.get(row)
        if (group[row] !== -1 || (members && (items === inside || members.at(-1) === leaf)))
          throw Error('Conflicting bus ' + n + ' in ' + name)
        if (items === inside) group[row] = leaf
        else if (members) members.push(leaf)
        else shared.set(row, [leaf])
      }
  }
  if (new Set(labels).size !== labels.length || labels.includes('External'))
    labels.forEach((s, i) => {
      labels[i] = i + 1 + ' ' + s
    })
  if (shared.size) {
    for (const row of shared.keys()) group[row] = labels.length
    labels.push('External')
  }
  const missing = group.indexOf(-1)
  if (missing >= 0) throw Error('Missing bus ' + buses[missing])
  return { group, shared, labels }
}
