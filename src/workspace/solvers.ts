/** Reads solver files: the case each names, its optional state file, and the output its runs
 *  write. */

import * as vscode from 'vscode'

import { reference, uriOf } from '../extension/uris.js'
import { readSolver, type ResolvedStudy } from '../library/gridkit/solver-file.js'
import { stat } from '../platform/files.js'
import { outputPath } from '../platform/host.js'
import { isAbsolute } from '../platform/path.js'

/** Resolves `path` as GridKit does in `solver`: relative to its folder unless absolute. */
const near = (solver: vscode.Uri, path: string) =>
  isAbsolute(path)
    ? path.startsWith('/') && solver.scheme !== 'file'
      ? solver.with({ path })
      : uriOf(path)
    : vscode.Uri.joinPath(solver, '..', path.replaceAll('\\', '/'))

export async function solverAt(solver: vscode.Uri): Promise<ResolvedStudy> {
  const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(solver))
  let parsed
  try {
    parsed = readSolver(text)
  } catch (error) {
    throw Object.assign(new Error('Invalid solver file. ' + (error as Error).message), {
      range: { start: [0, 0], end: [0, 1] },
    })
  }
  const { inputs, output, tmax, layout, format } = parsed
  const paths = Object.fromEntries(
    [...inputs].map(([key, value]) => [key, near(solver, value).toString()]),
  )
  return {
    text,
    inputs: paths,
    model: paths.system_model_file!,
    tmax,
    layout,
    format,
    ...(output && { output: outputPath(reference(near(solver, output))) }),
  }
}
/** Whether the file at `uri` does not exist. An unreachable file (remote or network drive) does
 *  not count as gone. */
export const gone = (uri: vscode.Uri) =>
  Promise.resolve(stat(reference(uri))).then(
    () => false,
    (error: unknown) => (error as { code?: string })?.code === 'ENOENT',
  )
