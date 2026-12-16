import { type GridKit, PROGRAM } from '../../protocol/simulation.js'
export async function runtimeOf(gridkit: GridKit) {
  if (gridkit.path.trim())
    throw new Error(
      'GridKit Path needs a desktop or remote workspace. Clear it to use the included solver.',
    )
  return { kind: 'wasm' as const, program: PROGRAM }
}
export const launch = () => {
  throw new Error('Native execution requires a desktop or remote workspace.')
}
export const terminateRuntime = async () => {}
export const sweepOrphans = async () => {}
