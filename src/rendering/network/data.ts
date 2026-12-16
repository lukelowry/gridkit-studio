import { Data } from 'latkit'

import type { CaseRowsCursor, CaseRowsPage, FieldSelection } from '../../protocol/data.js'
import type { Source } from '../../protocol/messages.js'
import { bridge } from '../../webview/bridge.js'

/** One projection per revision. Additional mappings only request the missing columns. */
export class NetworkData {
  readonly data = new Data('case')
  readonly #installed = new Map<string, Set<string>>()
  #key?: string

  constructor(readonly source: Source) {}

  async ensure(selection: readonly FieldSelection[], signal: AbortSignal) {
    signal.throwIfAborted()
    const fields: FieldSelection[] = []
    for (const { table, fields: names } of selection) {
      const installed = this.#installed.get(table)
      if (!installed) fields.push({ table, fields: names })
      else {
        const missing = names.filter((name) => !installed.has(name))
        if (missing.length) fields.push({ table, fields: missing, extend: true })
      }
    }
    if (!fields.length) return
    // References may target a table whose columns are already complete.
    for (const table of this.#installed.keys())
      if (!fields.some((item) => item.table === table))
        fields.push({ table, fields: [], extend: true })
    let cursor: CaseRowsCursor | undefined
    do {
      const page: CaseRowsPage = await bridge.request(
        'caseRows',
        { ...this.source, fields, cursor },
        signal,
      )
      signal.throwIfAborted()
      this.#key ??= page.key
      if (page.key !== this.#key) throw new Error('The case changed while its rows loaded.')
      this.data.apply(page.bytes)
      cursor = page.next
    } while (cursor)
    // On interruption a retry will overwrite any partial columns before using them.
    for (const item of fields) {
      let installed = this.#installed.get(item.table)
      if (!installed) this.#installed.set(item.table, (installed = new Set()))
      for (const name of item.fields) installed.add(name)
    }
  }

  destroy() {
    this.data.destroy()
  }
}
