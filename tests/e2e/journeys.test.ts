/** User journeys in a real window on a real GPU. Details belong to the unit, contract and host
 *  suites; these check that the pieces work together. */

import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'

import { suite, suiteSetup, suiteTeardown, test } from 'mocha'
import type { Frame } from 'playwright-core'
import { PNG } from 'pngjs'
import * as vscode from 'vscode'

import type { TileRequest } from '../../src/protocol/data.js'
import { menuContext } from '../../src/protocol/menus.js'
import {
  idle,
  simpleDialog,
  stats,
  type TestHost,
  testHost,
  until,
  visible,
  VM,
} from './harness.js'

/** Waits for the PNG at `path` and asserts it is not a single color. */
async function png(path: string): Promise<PNG> {
  const image = await until(async () => {
    try {
      return PNG.sync.read(await readFile(path))
    } catch {
      return undefined
    }
  }, 'the image written')
  const colors = new Set<number>()
  for (let at = 0; at < image.data.length; at += 4) colors.add(image.data.readUInt32BE(at))
  assert.ok(colors.size > 1, 'the image draws more than its background')
  return image
}

/** A valid MP4 can still have the entire picture squeezed into its top left corner. */
async function videoFrame(preview: Frame, path: string, width: number, height: number) {
  const bytes = await readFile(path)
  const frame = await preview.evaluate(async (encoded) => {
    const clip = document.querySelector('video')!
    await new Promise<void>((resolve, reject) => {
      clip.onerror = () => reject(new Error(clip.error?.message ?? 'Cannot decode the video'))
      clip.onloadedmetadata = () => {
        clip.currentTime = clip.duration / 2
      }
      clip.onseeked = () => resolve()
      clip.src = 'data:video/mp4;base64,' + encoded
    })
    const canvas = document.createElement('canvas')
    canvas.width = 160
    canvas.height = 90
    const context = canvas.getContext('2d')!
    context.drawImage(clip, 0, 0, canvas.width, canvas.height)
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
    const red = pixels.filter((_, i) => i % 4 === 0)
    const corners = [red[0], red[canvas.width - 1], red[red.length - canvas.width], red.at(-1)]
    return { size: [clip.videoWidth, clip.videoHeight], corners, darkest: Math.min(...red) }
  }, bytes.toString('base64'))
  assert.deepEqual(frame.size, [width, height], path)
  assert.ok(
    frame.corners.every((red) => red! > 80),
    `${path} has black borders: ${frame.corners}`,
  )
  assert.ok(frame.darkest < 180, `${path} is blank`)
}

suite('Journeys', function () {
  this.timeout(180_000)
  let bench: TestHost

  suiteSetup(async () => {
    bench = await testHost()
    await simpleDialog(true)
  })
  suiteTeardown(() => simpleDialog(undefined))

  test('projection stays in the editor and follows its exported framing', async () => {
    const { uri, network } = await bench.openCase('cases/ACTIVSg2000/ACTIVSg2000.case.json')
    const configuration = () =>
      vscode.workspace.getConfiguration('gridkitStudio', uri).get('network.projection')
    const before = configuration()
    const session = bench.studio.get(uri.toString())!
    await bench.title('Globe')
    await until(
      () => network.evaluate<boolean>("gridkitStats().space.earth.projection === 'globe'"),
      'earth shown as a globe',
    )
    await until(() => session.framing?.projection === 'globe', 'the globe framing reaches Export')
    assert.equal(configuration(), before)
    await vscode.commands.executeCommand('workbench.action.keepEditor')
    await bench.open()
    await vscode.commands.executeCommand('vscode.openWith', uri, 'gridkitStudio.network')
    const restored = await bench.view('network', uri.toString())
    await visible(restored, 'canvas[data-rendered=true]')
    assert.equal(await restored.evaluate('gridkitStats().space.earth.projection'), 'globe')
    await bench.title('Flat')
    await until(() => session.framing?.projection === 'mercator', 'flat framing reaches Export')
    await bench.reset()
  })

  test('every view draws the case, and a bus picked in the Network is picked in all', async () => {
    const network = await bench.open()
    assert.equal(await network.locator('[role=toolbar]').count(), 0)
    await bench.title('Tilt')
    await until(
      () => network.evaluate<boolean>('gridkitSelection().camera.pitch > 0'),
      'camera tilts',
    )
    await bench.title('Flat')
    await until(
      () => network.evaluate<boolean>('gridkitSelection().camera.pitch === 0'),
      'camera flattens',
    )
    await bench.title('Toggle Orbit')
    await until(() => network.evaluate<boolean>('gridkitSelection().orbit !== 0'), 'orbit starts')
    await bench.title('Toggle Orbit')
    await until(() => network.evaluate<boolean>('gridkitSelection().orbit === 0'), 'orbit stops')
    const table = await bench.show('data')
    await visible(table, 'tbody .cell')
    assert.ok(await table.getByRole('button', { name: 'State', exact: true }).isDisabled())
    await bench.title('Fit All')
    await idle(network)
    const box = (await network.locator('canvas').boundingBox())!
    const ids = bench.source.buses.map(({ number }) => number)
    const points = await network.evaluate<([number, number] | null)[]>(
      `Promise.all(${JSON.stringify(ids)}.map(id => gridkitLocate({ table: 'Bus', id })))`,
    )
    const away = (point: [number, number] | null) =>
      point ? Math.hypot(point[0] - box.width / 2, point[1] - box.height / 2) : Infinity
    const nearest = points.reduce(
      (best, point, i) => (away(point) < away(points[best]!) ? i : best),
      0,
    )
    const bus = ids[nearest]!
    const [x, y] = points[nearest]!
    await bench.page.mouse.click(box.x + x, box.y + y)
    await until(() => bench.session.selection?.id === bus, 'the bus picked')
    await visible(table, 'tbody tr.selected')
    await bench.capture('journey-views')
    // After a device loss latkit recreates the device and keeps drawing, without reloading the
    // page or losing the selection.
    const before = await idle(network)
    await network.evaluate('gridkitLose()')
    await until(async () => {
      const now = await stats<{ frames: number; complete: boolean; lost: boolean }>(network)
      return !now.lost && now.complete && now.frames > before.frames
    }, 'the Network drawn again on a new device')
    assert.deepEqual(
      await network.evaluate('gridkitSelection().entities'),
      [{ table: 'Bus', id: bus }],
      'the pick kept',
    )
  })

  test('a solver applies partition colors without opening a recording until samples exist', async () => {
    const solver = vscode.Uri.joinPath(bench.solver, '..', 'partition.solver.json')
    await bench.write(
      JSON.stringify({
        system_model_file: 'IEEE39.case.json',
        partition_file: 'IEEE39.partition.json',
        state_file: 'IEEE39.state.json',
        output_file: 'missing.csv',
        events: [],
        tmax: 2,
      }),
      solver,
    )
    const { session, network } = await bench.openSolver(solver)
    assert.equal(session.results, undefined)
    assert.equal(session.monitors.length, 0)
    assert.equal(session.mappings.vertexColor?.field, 'partition.group')
    await idle(network)
    const drawn = await network.evaluate<{ vertexColor: { field: string } }>(
      'gridkitStats().mappings',
    )
    assert.equal(drawn.vertexColor.field, 'partition.group')
    const data = await bench.show('data')
    const kv = 'thead th[data-field="params.kv"]'
    const vr = 'tbody td[data-field="state.Vr"]'
    await visible(data, kv)
    assert.equal(await data.locator('[data-field^="state."]').count(), 0)
    await data.getByRole('button', { name: 'State', exact: true }).click()
    await visible(data, vr)
    assert.equal(await data.locator('[data-field^="params."], [data-field^="ports."]').count(), 0)
    assert.equal(await data.getByRole('combobox').count(), 0)
    assert.equal(await data.locator('table').getAttribute('aria-label'), 'State Bus fields')
    await data.getByRole('button', { name: 'Model', exact: true }).click()
    await visible(data, kv)
    assert.equal(await data.locator(vr).count(), 0)
    session.channel('vertexColor', { table: 'Bus', field: 'params.kv' })
    assert.equal(session.mappings.vertexColor?.field, 'params.kv')
    session.channel('vertexColor', 'auto')
    assert.equal(session.mappings.vertexColor?.field, 'partition.group')
  })
  test('a run of the solver file is followed live, then played', async () => {
    await bench.record(VM.table, [VM.field, 'Va'])
    bench.session.showMonitor(VM)
    await bench.writeSolver({ tmax: 2, dt_monitor: 0.001, events: [] })
    bench.explorer('Run DynamicSimulation')
    const monitor = await bench.view('monitor')
    await until(() => bench.session.run?.state === 'complete', 'the run ends', 120_000)
    await visible(monitor, 'canvas[data-rendered=true]')
    const voltage = monitor.getByRole('option', { name: 'Bus Vm [p.u.]', exact: true })
    const label = voltage.locator('.monitor-row__name')
    assert.equal(await label.textContent(), 'Bus Vm [p.u.]')
    const sash = monitor.locator('.monitors__sash')
    const box = (await sash.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await bench.page.mouse.move(x, y)
    await bench.page.mouse.down()
    await bench.page.mouse.move(x + 128, y)
    await bench.page.mouse.up()
    await until(async () => (await label.textContent()) === 'Vm', 'the compact monitor label')
    await sash.dblclick()
    await until(
      async () => (await label.textContent()) === 'Bus Vm [p.u.]',
      'the full monitor label',
    )
    const end = bench.session.results!.domain[1]
    await until(
      async () =>
        (
          await monitor.evaluate<number[] | undefined>(
            'document.querySelector("canvas").gridkitPlot().span',
          )
        )?.[1] === end,
      'the plot holds the whole run',
    )
    await bench.playback('Previous Sample').click()
    await until(() => bench.session.transport.currentT() < end, 'the status bar steps back')
    await bench.capture('journey-run')

    const angle = { table: 'Bus', field: 'Va' }
    const worker = bench.studio.client.worker
    const call = worker.call.bind(worker)
    let offline = true
    worker.call = (method, input, signal) => {
      if (method === 'tile' && (input as TileRequest).field === angle.field && offline)
        return Promise.reject(new Error('Tile temporarily unavailable'))
      return call(method, input, signal)
    }
    try {
      bench.session.split(angle)
      const notice = monitor
        .locator('.plot [role="status"]')
        .filter({ hasText: 'Tile temporarily unavailable' })
      await notice.waitFor({ state: 'visible' })
      offline = false
      await notice.waitFor({ state: 'detached' })
    } finally {
      worker.call = call
    }
    const together = (frame: Frame, from: number, to: number) =>
      until(async () => {
        const plots = await frame.evaluate<{ at?: number }[]>(
          'globalThis.gridkitMonitor?.().plots ?? []',
        )
        const at = plots[0]?.at
        return (
          plots.length === 2 && at !== undefined && at === plots[1]?.at && at >= from && at <= to
        )
      }, `both Monitor plots between ${from} and ${to} s`)
    bench.session.transport.seek(0)
    bench.session.transport.play()
    await together(monitor, 0.001, end - 0.001)
    await bench.show('data')
    bench.session.transport.pause()
    bench.session.transport.seek(0.75)
    const reopened = await bench.show('monitor')
    await together(reopened, 0.75, 0.75)
  })

  test('the Network image keeps its size and each video layout fills the frame', async () => {
    const network = await bench.open()
    // A video keeps the Network's idle framing: its camera and canvas size.
    await idle(network)
    const framing = await network.evaluate<unknown>(
      `({ camera: gridkitSelection().camera, projection:gridkitSelection().projection, orbit:gridkitSelection().orbit, size: [document.querySelector('canvas').clientWidth, document.querySelector('canvas').clientHeight] })`,
    )
    await until(
      () => JSON.stringify(bench.session.framing) === JSON.stringify(framing),
      'the framing a video keeps',
    )
    const image = vscode.Uri.joinPath(bench.uri, '..', 'IEEE39 network.png')
    await rm(image.fsPath, { force: true })
    const summary = await bench.studio.files.read(bench.key)
    const context = menuContext(summary, {
      uri: summary.uri,
      version: summary.version,
      origin: 'network',
    })
    const { command } = bench.menus.find('webview/context', 'Export Image', {
      ...bench.keys(),
      ...context,
      webviewId: 'gridkitStudio.network',
    })
    bench.command(command, context)
    await bench.dialog(image.fsPath)
    const { width } = await png(image.fsPath)
    const shown = await network.evaluate<number>(
      'document.querySelector("canvas").getBoundingClientRect().width',
    )
    assert.ok(Math.abs(width - 2 * shown) <= 2, `${width} wide for ${shown}`)

    await bench.results()
    const exporter = await bench.show('export')
    await visible(exporter, '[data-testid="export"]')
    await exporter.getByLabel('Theme', { exact: true }).selectOption({ label: 'Light' })
    const start = exporter.locator('[data-testid="export-start"]')
    const videos: [string, number, number][] = []
    for (const [mode, width, height] of [
      ['Network', 1280, 720],
      ['Stacked', 1920, 1080],
      ['Side by side', 1280, 720],
      ['Monitor', 1280, 720],
    ] as const) {
      const video = vscode.Uri.joinPath(bench.uri, '..', `IEEE39 ${mode}.mp4`)
      await rm(video.fsPath, { force: true })
      const both = mode === 'Stacked' || mode === 'Side by side'
      for (const name of ['Network', 'Monitor']) {
        const toggle = exporter.getByRole('switch', { name, exact: true })
        const on = both || mode === name
        if (((await toggle.getAttribute('aria-checked')) === 'true') !== on) await toggle.click()
      }
      if (both) await exporter.getByLabel('Layout', { exact: true }).selectOption({ label: mode })
      await exporter.getByLabel('Size', { exact: true }).selectOption({ label: `${height}p` })
      await until(() => start.isEnabled(), 'the export can start')
      await start.press('Enter')
      await bench.dialog(video.fsPath)
      await until(
        async () => !(await exporter.evaluate<boolean>('gridkitExport().running')),
        'the video written',
      )
      videos.push([video.fsPath, width, height])
    }
    // Decode in a test webview. VS Code's workbench only plays media from its own origin.
    const panel = vscode.window.createWebviewPanel(
      'videoCheck',
      'Video check',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        localResourceRoots: [],
      },
    )
    try {
      panel.webview.html =
        '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; media-src data:"><video id="video-check"></video>'
      const preview = await until(async () => {
        for (const frame of bench.page.frames())
          if (
            await frame
              .locator('#video-check')
              .count()
              .catch(() => 0)
          )
            return frame
      }, 'the video preview')
      for (const [path, width, height] of videos) await videoFrame(preview, path, width, height)
    } finally {
      panel.dispose()
    }
  })
})
