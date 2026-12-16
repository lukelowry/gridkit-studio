/** The open case files. The worker reads each one whole, again whenever it changes on disk, and
 *  Problems lists its issues. Studio never writes a case. */

import * as vscode from 'vscode'

import type { Client } from '../extension/client.js'
import { diagnosed, isDiagnosed, notice, SHOW_PROBLEMS } from '../extension/report.js'
import { uriOf } from '../extension/uris.js'
import { caseless } from '../platform/host.js'
import { nameOf } from '../platform/path.js'
import { failedWith, type Problem, quiet, superseded } from '../protocol/errors.js'
import { isSolverFile } from '../protocol/ids.js'
import { type Element, revisionOf, type SourceRange, type Summary } from '../protocol/messages.js'
import { solverAt } from './solvers.js'

/** How long a changed file must stay unchanged before it is read again, so a save written in parts
 *  or a checkout of many files reads once. */
const SETTLE_MS = 100
const samePath = (a: string, b: string) =>
  a === b || (caseless && a.toLowerCase() === b.toLowerCase())

const editorRange = ({ start, end }: SourceRange) =>
  new vscode.Range(start[0], start[1], end[0], end[1])

/** A case file's last summary, whether the file changed since, and why it failed to read. */
interface CaseFile {
  readonly summary?: Summary
  readonly stale: boolean
  readonly error?: string
}

interface Entry extends CaseFile {
  summary?: Summary
  stale: boolean
  error?: string
  /** The read in progress, dropped when the file changes. */
  pending?: Promise<Summary>
  reading?: AbortController
  /** The version whose issues Problems lists, and the validation in progress. */
  checked?: number
  checking?: AbortController
  /** Set when the worker crashed while reading this file: the file is not read again until it
   *  changes or Reload View runs. */
  failed?: Error
  /** Waiting for a changed file to settle; reads requested meanwhile wait for it. */
  settling?: { readonly settled: Promise<void>; settle(): void }
  timer?: ReturnType<typeof setTimeout>
  model?: string
  readonly watchers: Map<string, vscode.FileSystemWatcher>
  inputs: vscode.Uri[]
  output?: vscode.Uri
  outputTimer?: ReturnType<typeof setTimeout>
}

export class CaseFiles implements vscode.Disposable {
  readonly #entries = new Map<string, Entry>()
  /** Each read gets a new version. The worker answers with the version at which it first saw the
   *  current content, so rewriting a file unchanged changes nothing. */
  #version = 0
  readonly output = new vscode.EventEmitter<string>()
  readonly changed = new vscode.EventEmitter<string>()
  readonly diagnostics = vscode.languages.createDiagnosticCollection('gridkit')

  /** `report` shows read failures that Problems cannot place. */
  constructor(
    readonly client: Client,
    private readonly report: (error: unknown) => void,
  ) {}

  get(uri: string): CaseFile | undefined {
    return this.#entries.get(uri)
  }

  open(uri: string): void {
    if (this.#entries.has(uri)) return
    const entry: Entry = { stale: true, watchers: new Map(), inputs: [] }
    this.#entries.set(uri, entry)
    this.#watch(uri, entry)
    void this.read(uri).catch(() => {})
  }

  // Watch each folder once. File names can contain glob metacharacters.
  #watch(uri: string, entry: Entry) {
    const file = vscode.Uri.parse(uri)
    const directories = new Map<string, vscode.Uri>()
    for (const path of [file, ...entry.inputs, entry.output]) {
      if (!path || path.scheme === 'opfs') continue
      const dir = vscode.Uri.joinPath(path, '..')
      directories.set(dir.toString(), dir)
    }
    for (const [key, watcher] of entry.watchers) {
      if (directories.has(key)) continue
      watcher.dispose()
      entry.watchers.delete(key)
    }
    const changed = (path: vscode.Uri, deleted = false) => {
      if (samePath(path.path, file.path)) {
        if (deleted) this.#gone(uri)
        else this.#changed(uri)
      } else if (entry.inputs.some((input) => samePath(path.path, input.path))) this.#changed(uri)
      else if (entry.output && samePath(path.path, entry.output.path)) {
        clearTimeout(entry.outputTimer)
        entry.outputTimer = setTimeout(() => this.output.fire(uri), SETTLE_MS)
      }
    }
    for (const [key, dir] of directories) {
      if (entry.watchers.has(key)) continue
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, '*'))
      watcher.onDidCreate(changed)
      watcher.onDidChange(changed)
      watcher.onDidDelete((path) => changed(path, true))
      entry.watchers.set(key, watcher)
    }
  }

  #dispose(entry: Entry) {
    this.#stop(entry)
    clearTimeout(entry.outputTimer)
    for (const watcher of entry.watchers.values()) watcher.dispose()
  }

  close(uri: string): void {
    const entry = this.#entries.get(uri)
    if (!entry) return
    this.#entries.delete(uri)
    this.#dispose(entry)
    this.#clearDiagnostics(uri, entry)
    if (this.client.worker.running) void this.client.worker.call('release', { uri }).catch(() => {})
    this.changed.fire(uri)
  }

  #clearDiagnostics(uri: string, entry: Entry) {
    this.diagnostics.delete(vscode.Uri.parse(uri))
    if (
      entry.model &&
      ![...this.#entries].some(
        ([key, other]) => key !== uri && (other.model ?? key) === entry.model,
      )
    )
      this.diagnostics.delete(vscode.Uri.parse(entry.model))
  }

  /** The current summary of the case at `uri`, read again only if the file changed. Throws why it
   *  does not read, with diagnostics in Problems when it can place them. A superseded read resolves
   *  with the newer one. */
  async read(uri: string): Promise<Summary> {
    for (;;) {
      const entry = this.#entries.get(uri)
      if (!entry) throw new Error('This case is not open in GridKit Studio.')
      if (entry.failed) throw entry.failed
      if (entry.settling) {
        await entry.settling.settled
        continue
      }
      if (!entry.pending && !entry.stale && entry.summary) return entry.summary
      try {
        return await (entry.pending ?? this.#read(uri, entry))
      } catch (error) {
        if (!failedWith(error, 'superseded')) throw error
      }
    }
  }

  /** Like `read`, for a user action. A case with diagnostics throws a notice to fix them `before`
   *  the action. */
  async readable(uri: string, before?: string): Promise<Summary> {
    try {
      return await this.read(uri)
    } catch (error) {
      if (!isDiagnosed(error)) throw error
      throw notice(
        `${nameOf(uri)} has problems to fix ${before ? 'before ' + before : 'first'}.`,
        SHOW_PROBLEMS,
      )
    }
  }

  async reveal(uri: string, element?: Element): Promise<void> {
    const selection =
      element &&
      editorRange(
        await this.client.worker.call('locate', {
          ...revisionOf(await this.read(uri)),
          ...element,
        }),
      )
    const options: vscode.TextDocumentShowOptions = {
      viewColumn: vscode.ViewColumn.Beside,
      preserveFocus: false,
      ...(selection && { selection }),
    }
    await vscode.commands.executeCommand(
      'vscode.openWith',
      vscode.Uri.parse(element ? (this.#entries.get(uri)?.model ?? uri) : uri),
      'default',
      options,
    )
  }

  /** The worker stopped with `error`. The new worker reads every file again, except those being
   *  read during the crash, which wait for a change or Reload View. */
  restart(error: Error): void {
    for (const [uri, entry] of this.#entries) {
      const failed = entry.pending
        ? new Error(`${error.message} Save ${nameOf(uri)} or run Reload View to read it again.`)
        : undefined
      this.#stop(entry)
      Object.assign(entry, { checked: undefined, stale: true, error: error.message, failed })
      this.changed.fire(uri)
      if (!failed) void this.read(uri).catch(() => {})
    }
  }

  /** Explicit reload also recovers files missed by the watcher or interrupted by a crash. */
  retry(uri: string): void {
    this.#changed(uri)
  }

  #stop(entry: Entry): void {
    entry.reading?.abort()
    entry.checking?.abort()
    entry.pending = undefined
    this.#endSettling(entry)
  }

  /** Ends `entry`'s settle wait and releases reads waiting on it. */
  #endSettling(entry: Entry): void {
    clearTimeout(entry.timer)
    entry.settling?.settle()
    entry.settling = undefined
  }

  /** The file changed on disk: mark it stale and read it once it settles. */
  #changed(uri: string): void {
    const entry = this.#entries.get(uri)
    if (!entry) return
    entry.reading?.abort()
    entry.checking?.abort()
    entry.pending = undefined
    entry.failed = undefined
    clearTimeout(entry.timer)
    if (!entry.settling) {
      let settle!: () => void
      const settled = new Promise<void>((resolve) => (settle = resolve))
      entry.settling = { settled, settle }
    }
    entry.timer = setTimeout(() => {
      this.#endSettling(entry)
      void this.read(uri).catch(() => {})
    }, SETTLE_MS)
    if (entry.stale) return
    entry.stale = true
    this.changed.fire(uri)
  }

  /** The file was deleted: keep the last summary, marked stale, until it reappears. */
  #gone(uri: string): void {
    const entry = this.#entries.get(uri)
    if (!entry) return
    this.#stop(entry)
    Object.assign(entry, {
      ...(isSolverFile(uri) && { summary: undefined }),
      stale: true,
      error: 'The file is missing.',
    })
    this.changed.fire(uri)
  }

  reload(uri: string) {
    this.#changed(uri)
    return this.readable(uri, 'running')
  }
  #read(uri: string, entry: Entry): Promise<Summary> {
    this.#endSettling(entry)
    const reading = (entry.reading = new AbortController())
    const current = () => this.#entries.get(uri) === entry && !reading.signal.aborted
    let model: string | undefined
    const fetch = async () => {
      const study = isSolverFile(uri) ? await solverAt(vscode.Uri.parse(uri)) : undefined
      if (!current()) throw superseded()
      model = study?.model
      if (study) {
        entry.inputs = [...new Set(Object.values(study.inputs))].map((input) =>
          vscode.Uri.parse(input),
        )
        entry.output = study.output ? uriOf(study.output) : undefined
        this.#watch(uri, entry)
      }
      return this.client.worker.call(
        'read',
        { uri, version: ++this.#version, study },
        reading.signal,
      )
    }
    const pending: Promise<Summary> = fetch()
      .then(
        (read) => {
          if (!current()) throw superseded()
          // Unchanged content keeps its summary object, so the views fetch nothing again.
          const summary = read.version === entry.summary?.version ? entry.summary : read
          const updated = summary !== entry.summary || entry.stale || entry.error !== undefined
          Object.assign(entry, { summary, stale: false, error: undefined })
          // Clear diagnostics from another version or a failed read right away.
          if (entry.checked !== summary.version || entry.model !== model) {
            this.#clearDiagnostics(uri, entry)
            entry.model = model
            this.#check(uri, entry, summary)
          }
          if (updated) this.changed.fire(uri)
          return summary
        },
        (error: Error & Pick<Problem, 'range' | 'problems'>) => {
          if (!current()) throw superseded()
          entry.checking?.abort()
          this.#clearDiagnostics(uri, entry)
          Object.assign(entry, {
            model,
            ...(isSolverFile(uri) && { summary: undefined }),
            stale: true,
            error: error.message,
            checked: undefined,
          })
          // Problems shows errors that have a location; anything else is reported.
          const places = error.problems?.length
            ? error.problems
            : error.range
              ? [{ message: error.message, range: error.range }]
              : []
          if (places.length) {
            this.diagnostics.set(
              vscode.Uri.parse(entry.model ?? uri),
              places.map(
                ({ message, range }) => new vscode.Diagnostic(editorRange(range), message),
              ),
            )
            diagnosed(error)
          } else this.report(error)
          this.changed.fire(uri)
          throw error
        },
      )
      .finally(() => {
        if (entry.pending === pending) entry.pending = undefined
      })
    entry.pending = pending
    return pending
  }

  /** Lists the case's validation issues in Problems, once per version. */
  #check(uri: string, entry: Entry, summary: Summary): void {
    entry.checking?.abort()
    const checking = (entry.checking = new AbortController())
    entry.checked = undefined
    void this.client.worker.call('validate', revisionOf(summary), checking.signal).then(
      (issues) => {
        if (checking.signal.aborted || this.#entries.get(uri) !== entry) return
        entry.checked = summary.version
        this.diagnostics.set(
          vscode.Uri.parse(entry.model ?? uri),
          issues.map((issue) =>
            Object.assign(
              new vscode.Diagnostic(
                editorRange(issue),
                issue.message,
                issue.severity === 'error'
                  ? vscode.DiagnosticSeverity.Error
                  : vscode.DiagnosticSeverity.Warning,
              ),
              { source: 'GridKit' },
            ),
          ),
        )
      },
      (error: unknown) => {
        if (entry.checking === checking) entry.checked = undefined
        if (!checking.signal.aborted && !quiet(error)) this.report(error)
      },
    )
  }

  dispose() {
    for (const entry of this.#entries.values()) {
      this.#dispose(entry)
    }
    this.#entries.clear()
    this.output.dispose()
    this.changed.dispose()
    this.diagnostics.dispose()
  }
}
