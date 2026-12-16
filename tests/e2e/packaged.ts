/** Exercise the installed production webviews without the benchmark hooks. Local only. */
import assert from 'node:assert/strict'

import { TestHost, visible } from './harness.js'

export async function run() {
  const bench = await TestHost.start()
  try {
    const network = await bench.view('network')
    assert.equal(await network.evaluate(() => 'gridkitLifecycle' in window), false)
    await visible(network, 'canvas[data-rendered=true]')
    const { session } = await bench.openSolver(bench.solver)
    const data = await bench.show('data')
    await visible(data, 'tbody .cell')
    assert.equal(await data.getByRole('combobox').count(), 0)
    const filter = bench.page.getByRole('button', { name: /Filter by Element Type/ })
    const input = bench.page.locator('.quick-input-widget:visible .quick-input-box input').first()
    await filter.click({ timeout: 5000 })
    await input.fill('Branch', { timeout: 5000 })
    await input.press('Escape')
    await visible(data, 'table[aria-label="Model Bus fields"] tbody .cell')
    await filter.click({ timeout: 5000 })
    await input.fill('Branch', { timeout: 5000 })
    await input.press('Enter')
    await visible(data, 'table[aria-label="Model Branch fields"] tbody .cell')
    assert.equal(session.table.type, 'Branch')
    await data.getByRole('button', { name: 'State', exact: true }).click()
    await visible(data, 'table[aria-label^="State "] tbody .cell')
    const large = await bench.openCase('cases/ACTIVSg70k/ACTIVSg70k.case.json')
    assert.equal(bench.studio.state(large.uri.toString()).summary?.counts.Bus, 70000)
    assert.deepEqual(bench.studio.reporter.errors, [])
    console.log('Verified production network, solver, native Data picker and 70k rendering.')
  } finally {
    await bench.finish()
  }
}
