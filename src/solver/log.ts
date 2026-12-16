/** Parses GridKit's output lines for Studio's log: a level, and the text without the
 *  `[LEVEL][…][…]` prefix. The text is kept verbatim. */

interface SolverLine {
  level: 'error' | 'warn' | 'info' | 'debug'
  text: string
}

/** The most of one line Studio keeps. A debug dump of a whole case's values is cut there. */
const LINE_CHARS = 4096

/** `line` truncated at LINE_CHARS, noting how many characters were cut. */
const clipped = (line: string) =>
  line.length <= LINE_CHARS
    ? line
    : `${line.slice(0, LINE_CHARS)}… (${(line.length - LINE_CHARS).toLocaleString()} more characters)`

/** A level, then any bracketed parts, then the text: the four levels GridKit's Logger prints.
 *  SUMMARY and MESSAGE map to info. */
const PRINTED = /^\[(ERROR|WARNING|SUMMARY|MESSAGE)\](?:\[[^\]]*\])*\s*(.*)$/
const LEVELS = { ERROR: 'error', WARNING: 'warn', SUMMARY: 'info', MESSAGE: 'info' } as const

/** Parses one line GridKit printed. A line without a level is info. */
export function readSolverLine(raw: string): SolverLine {
  const printed = PRINTED.exec(raw.trim())
  return printed
    ? { level: LEVELS[printed[1] as keyof typeof LEVELS], text: printed[2]! }
    : { level: 'info', text: raw.trim() }
}

/** Bound log traffic before lines enter either worker queue. */
const LOG_LINES = 100
const LOG_CHARS = 64 << 10
const LOG_MS = 1000

export interface SolverMessage {
  level: SolverLine['level']
  message: string
  raw?: string
}

/** GridKit sometimes prints a reason on the line after [ERROR]. Keep the first reason,
 *  even when later messages repeat it. Only a failed exit makes it a run failure. */
export function solverLog(send: (message: SolverMessage) => void) {
  let failure: string | undefined
  let window = -Infinity
  let lines = 0
  let chars = 0
  let dropped = 0
  const flush = () => {
    if (dropped) send({ level: 'info', message: `${dropped} solver lines omitted.` })
    dropped = 0
  }
  return {
    get failure() {
      return failure
    },
    flush,
    line(raw: string) {
      const line = clipped(raw)
      const { level, text } = readSolverLine(line)
      if (!text) {
        if (level === 'error') failure ??= ''
        return
      }
      const error = level === 'error' || failure === ''
      const first = error && !failure
      if (first) failure = text
      const now = performance.now()
      if (now - window > LOG_MS) {
        flush()
        window = now
        lines = chars = 0
      }
      chars += line.length
      if (!first && (++lines > LOG_LINES || chars > LOG_CHARS)) {
        dropped++
        return
      }
      send({
        level: first ? 'error' : error ? 'debug' : level,
        message: text,
        ...(text !== line.trim() && { raw: line }),
      })
    },
  }
}
