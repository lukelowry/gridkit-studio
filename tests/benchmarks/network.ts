/** Local benchmark of the 70k network and its solver with initial state. */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import * as vscode from 'vscode'

import { idle, pause, testHost, until } from '../e2e/harness.js'

interface FrameStats {
  frames: number
  rows: number
  instances: number
  cpuMs: number
  gpuMs: number
  complete: boolean
}

function timings(values: number[]) {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b)
  const at = (p: number) =>
    list.length ? Number(list[Math.floor((list.length - 1) * p)]!.toFixed(2)) : null
  return { median: at(0.5), p95: at(0.95) }
}

export async function run() {
  const bench = await testHost()
  try {
    const output = join(process.env.GRIDKIT_TEST_OUTPUT!, 'bench')
    await mkdir(output, { recursive: true })
    const uri = await bench.copyCase('cases/ACTIVSg70k/ACTIVSg70k.case.json')
    const solver = await bench.writeSolver({ tmax: 1, events: [] }, uri)
    // Time the same model with and without its state. Keep fixture copies out of the timings.
    const firstFrame = async (file: vscode.Uri) => {
      await vscode.commands.executeCommand('workbench.action.closeAllEditors')
      const start = performance.now()
      const frame = await bench.open(file)
      return { frame, ms: Math.round(performance.now() - start) }
    }
    const { frame: network, ms: openMs } = await firstFrame(uri)
    const session = bench.studio.get(uri.toString())!
    const summary = bench.studio.state(uri.toString()).summary!
    const metrics = summary.definition.drawing.metrics!
    assert.equal(metrics.placed, true)
    await vscode.commands.executeCommand('notifications.clearAll')
    const initial = await idle<FrameStats>(network)
    assert.ok(initial.complete)
    const canvas = network.locator('canvas')
    const box = (await canvas.boundingBox())!
    await canvas.screenshot({ path: join(output, 'network-70k.png') })
    const mouse = bench.page.mouse
    await mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await mouse.down()
    const samples = network.evaluate(async () => {
      const stats = (window as unknown as Window & { gridkitStats: () => FrameStats }).gridkitStats
      let last = stats().frames
      let previous = 0
      const draws: { ms: number; cpu: number; gpu: number; instances: number }[] = []
      const start = performance.now()
      while (performance.now() - start < 2000) {
        const time = await new Promise<number>((resolve) => requestAnimationFrame(resolve))
        const { frames, cpuMs, gpuMs, instances } = stats()
        if (last === frames) continue
        if (previous) draws.push({ ms: time - previous, cpu: cpuMs, gpu: gpuMs, instances })
        last = frames
        previous = time
      }
      return draws
    })
    const since = performance.now()
    while (performance.now() - since < 2000) {
      const shift = Math.sin(((performance.now() - since) * Math.PI) / 500)
      await mouse.move(box.x + box.width / 2 + (shift * box.width) / 10, box.y + box.height / 2)
      await pause(8)
    }
    await mouse.up()
    const draws = await samples
    assert.ok(draws.length > 0, 'drag produced no frames')
    await vscode.commands.executeCommand('gridkitStudio.fitAll', uri)
    await idle(network)
    const point = await network.evaluate<[number, number] | null>(
      "gridkitLocate({table:'Bus',id:59828})",
    )
    assert.ok(point, 'the base bus layer must locate the 765 kV bus')
    assert.ok(point[0] > 0 && point[0] < box.width && point[1] > 0 && point[1] < box.height)
    const click = performance.now()
    await mouse.click(box.x + point[0], box.y + point[1])
    await until(() => session.selection, 'pick at the bus location', 5000, 5)
    const pickMs = Math.round(performance.now() - click)
    // Two 765 kV buses share this substation with ten lower-voltage buses.
    assert.equal(session.selection?.table, 'Bus')
    assert.ok([59828, 59838].includes(Number(session.selection?.id)))
    // Switch back to the small fixture to release the large model before opening its solver.
    await vscode.commands.executeCommand('workbench.action.closeAllEditors')
    await bench.open()
    const { ms: solverOpenMs } = await firstFrame(solver)
    const study = bench.studio.state(solver.toString()).summary!
    assert.equal(study.counts.Bus, summary.counts.Bus)
    assert.equal(study.warning, undefined)
    const report = {
      openMs,
      solverOpenMs,
      pickMs,
      selected: session.selection,
      buses: summary.counts.Bus,
      metrics,
      rows: initial.rows,
      instances: Math.max(...draws.map((sample) => sample.instances)),
      frames: draws.length,
      frameIntervalMs: timings(draws.map((d) => d.ms)),
      cpuMs: timings(draws.map((d) => d.cpu)),
      gpuMs: timings(draws.map((d) => d.gpu)),
    }
    console.log(JSON.stringify(report))
    await writeFile(join(output, 'network-70k.json'), JSON.stringify(report, null, 2))
    assert.deepEqual(bench.studio.reporter.errors, [])
  } finally {
    await bench.finish()
  }
}
