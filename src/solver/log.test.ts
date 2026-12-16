import { describe, expect, it } from 'vitest'

import { readSolverLine, solverLog, type SolverMessage } from './log.js'

describe("GridKit's own lines", () => {
  it('reads the log level and keeps the message', () => {
    for (const [printed, level] of [
      ['ERROR', 'error'],
      ['WARNING', 'warn'],
      ['SUMMARY', 'info'],
      ['MESSAGE', 'info'],
    ] as const) {
      expect(readSolverLine(`[${printed}] some words`)).toEqual({ level, text: 'some words' })
      expect(readSolverLine(`[${printed}][a][b c] some words`)).toEqual({
        level,
        text: 'some words',
      })
    }
    expect(readSolverLine('  some words  ')).toEqual({ level: 'info', text: 'some words' })
  })

  it("logs a simulation's first error as the reason, and later ones as details", () => {
    const messages: SolverMessage[] = []
    const log = solverLog((line) => messages.push(line))
    log.line('[ERROR]')
    log.line(' ')
    log.line('  Invalid device')
    log.line('[ERROR][x] some words')
    log.line('[WARNING] careful')
    expect(log.failure).toBe('Invalid device')
    expect(messages).toEqual([
      { level: 'error', message: 'Invalid device' },
      { level: 'debug', message: 'some words', raw: '[ERROR][x] some words' },
      { level: 'warn', message: 'careful', raw: '[WARNING] careful' },
    ])
  })
  it('bounds solver traffic and still sends the first error', () => {
    const messages: SolverMessage[] = []
    const log = solverLog((line) => messages.push(line))
    for (let i = 0; i < 500; i++) log.line('step')
    log.line('[ERROR] failed')
    log.flush()
    expect(log.failure).toBe('failed')
    expect(messages).toHaveLength(102)
    expect(messages.at(-2)?.level).toBe('error')
    expect(messages.at(-1)?.message).toBe('400 solver lines omitted.')
  })
})
