/** The worker's case files, read whole from disk. A file rewritten unchanged keeps its case. */

import { versionOf } from '../library/case.js'
import type { Catalog } from '../library/gridkit/definition.js'
import { overlay } from '../library/gridkit/overlay.js'
import { type Case, diagnose, rangeIn, sourceRange } from '../library/index.js'
import { networkSelectionOf } from '../library/inspection.js'
import { CaseQueries } from '../library/rows.js'
import { fileURLToPath, nameOf } from '../platform/path.js'
import { problem, superseded } from '../protocol/errors.js'
import type { Revision, Summary, WorkerApi } from '../protocol/messages.js'
import type { Handlers } from '../protocol/rpc.js'
import { same, settled, type Stamp, stampAt } from '../solver/results/stamp.js'
import { caseBytes, parseCase, summarize } from './parsed.js'

/** A file as last read. `stamp` is set only when the file had settled. */
export interface CaseRead {
  readonly kase: Case
  readonly summary: Summary
  stamp?: Stamp
  queries?: CaseQueries
}

export function caseFiles(catalog: Catalog) {
  /** Each followed file's last read, and a token for the read in progress. */
  const files = new Map<string, { read?: CaseRead; reading?: object }>()

  const models = new Map<string, { base: Case; stamp?: Stamp }>()
  function prune() {
    const used = new Set([...files].map(([uri, f]) => f.read?.summary.study?.model ?? uri))
    for (const uri of models.keys()) if (!used.has(uri)) models.delete(uri)
  }
  /** The read at `revision`. Throws `superseded` once the file has changed. */
  function latest({ uri, version }: Revision): CaseRead {
    const read = files.get(uri)?.read
    if (read?.summary.version !== version) throw superseded()
    return read
  }

  const handlers: Pick<
    Handlers<WorkerApi>,
    'read' | 'validate' | 'networkSelection' | 'locate' | 'page' | 'release'
  > = {
    async read({ uri, version, study }, signal) {
      let file = files.get(uri)
      if (!file) files.set(uri, (file = {}))
      const reading = (file.reading = {})
      const current = () => {
        signal.throwIfAborted()
        if (files.get(uri) !== file || file.reading !== reading) throw superseded()
      }
      // Stamp before reading, so a change during the read causes another read next time.
      const at = BigInt(Date.now()) * 1_000_000n
      const model = study?.model ?? uri
      const stamp = await stampAt(fileURLToPath(model))
      if (!stamp) throw problem('invalid-input', nameOf(model) + ' is not there.')
      const before = file.read
      const cached = models.get(model)
      let base = cached?.base
      const kept = settled(stamp, at) ? stamp : undefined
      if (!base || !same(cached?.stamp, stamp)) {
        const bytes = await caseBytes(model, signal)
        current()
        const fingerprint = base ? await versionOf(catalog, bytes) : undefined
        if (!base || base.version !== fingerprint)
          base = await parseCase(bytes, model, catalog, fingerprint, signal)
        current()
        models.set(model, { base, stamp: kept })
      }
      const { kase, warning } = study
        ? await overlay(base, study, (path) => caseBytes(path, signal))
        : { kase: base, warning: undefined }
      current()
      if (before && before.kase.version === kase.version) return before.summary
      const summary = await summarize(kase, { uri, version }, signal)
      if (study) summary.study = study
      if (warning) summary.warning = warning
      current()
      before?.queries?.destroy()
      file.read = { kase, summary, stamp: kept }
      prune()
      return summary
    },
    async validate(revision, signal) {
      const read = latest(revision)
      const found = await diagnose(read.kase, signal)
      if (latest(revision) !== read) throw superseded()
      return found.map(({ offset, length, ...issue }) => ({
        ...issue,
        ...rangeIn(read.kase.file, { offset, length }),
      }))
    },
    networkSelection: async (input, signal) =>
      networkSelectionOf(latest(input).kase, input.entity, signal),
    locate: async (input) => {
      const { kase } = latest(input)
      return rangeIn(kase.file, sourceRange(kase, input, input.field))
    },
    async page({ revision, request }, signal) {
      const read = latest(revision)
      const queries = (read.queries ??= new CaseQueries(read.kase.columns()))
      const page = await queries.page(request, signal)
      if (latest(revision) !== read) throw superseded()
      return page
    },
    async release({ uri }) {
      files.get(uri)?.read?.queries?.destroy()
      files.delete(uri)
      prune()
      return null
    },
  }

  return {
    latest,
    handlers,
    read: (uri: string): CaseRead | undefined => files.get(uri)?.read,
    get count() {
      return files.size
    },
    dispose() {
      for (const file of files.values()) file.read?.queries?.destroy()
    },
  }
}
