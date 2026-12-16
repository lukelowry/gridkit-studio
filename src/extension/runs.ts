/** Runs a .solver.json from its context menu as a shell would, as in
 *  `DynamicSimulation IEEE39.solver.json` in its folder. Cancelling the notification stops it. */

import * as vscode from 'vscode'

import { nameOf } from '../platform/path.js'
import { formatNumber } from '../protocol/format.js'
import { isSolverFile, viewId } from '../protocol/ids.js'
import { targetOf } from '../protocol/menus.js'
import type { Results } from '../protocol/messages.js'
import { fileKey } from '../solver/results/stamp.js'
import type { Commands } from './commands.js'
import { gridkitOf } from './settings.js'
import { reference } from './uris.js'

async function save(uri: vscode.Uri) {
  const doc = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri.toString())
  if (doc?.isDirty && !(await doc.save()))
    throw Error('Save ' + nameOf(uri.toString()) + ' before running.')
}

async function cancellable<T>(
  token: vscode.CancellationToken,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const subscription = token.onCancellationRequested(() => controller.abort())
  if (token.isCancellationRequested) controller.abort()
  try {
    return await run(controller.signal)
  } finally {
    subscription.dispose()
  }
}

/** A run's progress from the `results` written so far, as a percentage and a message. */
function progressOf(results?: Results) {
  const { span, domain, frames } = results ?? {}
  if (!frames || !span || !domain || !(span[1] > span[0]))
    return { percent: 0, message: 'Starting' }
  return {
    percent: (100 * (domain[1] - span[0])) / (span[1] - span[0]),
    message: `${formatNumber(domain[1])} of ${formatNumber(span[1])} s`,
  }
}

export function registerRuns({ studio, registrations, command }: Commands) {
  const run = async (target: unknown) => {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to run GridKit.')
    const context = targetOf(target)
    const solver =
      target instanceof vscode.Uri
        ? target
        : context?.origin === 'network'
          ? vscode.Uri.parse(context.uri)
          : undefined
    if (!solver || !isSolverFile(solver.toString()))
      throw Error('Right-click a .solver.json to run it.')
    const uri = solver.toString()
    if (context && studio.files.get(uri)?.summary?.version !== context.version)
      throw Error('The solver has changed. Reopen the menu.')
    await save(solver)
    const session = studio.activate(uri)
    if (session.running) throw Error('This solver is already running.')
    const first = await studio.files.reload(uri)
    if (!first.study) throw Error('Missing solver settings.')
    const inputPaths = new Set(Object.values(first.study.inputs))
    const dirty = vscode.workspace.textDocuments.filter(
      (doc) => doc.isDirty && inputPaths.has(doc.uri.toString()),
    )
    for (const doc of dirty) await save(doc.uri)
    const summary = dirty.length ? await studio.files.reload(uri) : first
    const study = summary.study
    if (!study || study.text !== first.study.text)
      throw Error('Solver changed while saving. Run it again.')
    if (summary.warning) throw Error(summary.warning)
    if (!summary.recording.anything) throw Error('No records select signals in mon.')
    const output = study.output
    if (!output) throw Error('Set output_file before running.')
    const inputs = Object.fromEntries(
      Object.entries(study.inputs).map(([key, value]) => [key, reference(vscode.Uri.parse(value))]),
    )
    const outputKey = fileKey(output)
    if ([reference(solver), ...Object.values(inputs)].some((path) => fileKey(path) === outputKey))
      throw Error('output_file would replace an input.')
    const gridkit = gridkitOf(solver)
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab?.input
    if (
      tab instanceof vscode.TabInputCustom &&
      tab.viewType === viewId('network') &&
      tab.uri.toString() !== uri
    )
      await vscode.commands.executeCommand('vscode.openWith', solver, viewId('network'))
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `${gridkit.program} ${nameOf(solver.toString())}`,
        cancellable: true,
      },
      async (progress, token) => {
        let reported = 0
        // Settles when the run ends. Progress follows what the run has written, not what the
        // views show.
        await cancellable(token, (signal) =>
          session.start(
            summary,
            {
              solver: reference(solver),
              output,
              inputs,
              text: study.text,
              format: study.format,
              tmax: study.tmax,
              gridkit,
            },
            signal,
            (written) => {
              const { percent, message } = progressOf(written)
              progress.report({ increment: Math.max(0, percent - reported), message })
              reported = Math.max(reported, percent)
            },
          ),
        )
      },
    )
  }

  // A run starts only from a solver file's menu; opening the solver file shows what it wrote last
  // (Studio follows the active tab). Stop acts on the active case.
  registrations.push(studio.command('runSimulation', run))
  command('stopSimulation', ({ session }) => session.stop())
}
