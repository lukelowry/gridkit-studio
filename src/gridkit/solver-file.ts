type Json = Record<string, unknown>
export function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('Expected a JSON object')
  return value as Json
}
type Study = {
  format: 'csv' | 'binary'
  inputs: Record<string, string>
  output?: string
  tmax: number
}

export function readSolver(text: string): Study {
  const raw = object(JSON.parse(text))
  const { tmax, events, output_file: output, output_layout: layout = 'wide' } = raw
  if (typeof tmax !== 'number' || !Number.isFinite(tmax) || tmax <= 0) throw Error('Invalid tmax')
  if (!Array.isArray(events)) throw Error('Expected events')
  const inputs: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!key.endsWith('_file') || key === 'output_file') continue
    if (typeof value !== 'string' || !value.trim()) throw Error('Invalid ' + key)
    inputs[key] = value
  }
  if (!inputs.system_model_file) throw Error('Missing system_model_file')
  if (output !== undefined && (typeof output !== 'string' || !output.trim()))
    throw Error('Invalid output_file')
  const mode = typeof layout === 'string' && layout.toLowerCase()
  if (mode !== 'wide' && mode !== 'long') throw Error('Invalid output_layout')
  if (mode === 'long' && inputs.reference_file)
    throw Error('Reference comparison requires wide CSV')

  const format =
    typeof raw.output_format === 'string'
      ? raw.output_format.toLowerCase()
      : raw.output_format === undefined
        ? 'csv'
        : ''
  if (format !== 'csv' && format !== 'binary') throw Error('Invalid output_format')
  if (format === 'binary' && (mode !== 'wide' || inputs.reference_file))
    throw Error('Binary output requires wide layout without reference_file')
  return { format, inputs, output, tmax }
}
export interface ResolvedStudy extends Study {
  model: string
  text: string
}
