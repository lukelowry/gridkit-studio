import { createRequire } from 'node:module'

import { Data, Expr, reference } from 'latkit'
import { beforeAll, expect, it } from 'vitest'

import { catalog, definitionsOf } from '../library/gridkit/definition.js'
import { LAYOUT_GAP } from '../protocol/document.js'
import { defaults, EDGE_WIDTH, reader } from '../protocol/settings.js'
import { loadNative } from '../workers/native.js'
import type { Background } from './network/geography.js'
import { caseFit, networkScene, sampledFields, sceneFields, stylesOf } from './network/scene.js'
import { captionScene, plotScene } from './scenes.js'

/** Every class of the bundled catalog, as a case of each would define it. */
const definition = definitionsOf([...catalog.shapes.values()])
/** latkit's default theme, with map colors as `networkLook` gives them. */
const LOOK = {
  theme: {},
  map: { land: '#1f1f1f', water: '#14354f', line: '#666666', faint: '#303030' },
}
beforeAll(() => loadNative(createRequire(import.meta.url).resolve('latkit/wasm')))
it('builds native scenes and projects only mark fields with separate sampled sources', () => {
  using data = new Data('case')
  const settings = reader()
  const network = networkScene(data, definition.drawing, settings, LOOK, [])
  expect(network.layout).toEqual({ stress: { gap: LAYOUT_GAP } })
  // The wheel's default leaves every input to latkit. Only the space limits the camera, so a
  // view moves alike whether it fitted the case or opened at a saved camera.
  expect(network.controls).toEqual(
    expect.objectContaining({ keyboard: true, motion: 'system', gestures: {}, reach: 'space' }),
  )
  // A trackpad scrolls a canvas to pan and pinches to zoom.
  const trackpad = reader({ 'network.wheelBehavior': 'trackpad' })
  expect(networkScene(data, definition.drawing, trackpad, LOOK, []).controls).toMatchObject({
    gestures: { wheel: 'pan', 'control+wheel': 'zoom' },
  })
  const columns = sceneFields(definition, {
    vertexColor: { table: 'Bus', field: 'Vm' },
  })
  expect(columns.flatMap((table) => table.fields)).not.toContain('Vm')
  const busFields = (selection: typeof columns) =>
    selection.find((table) => table.table === 'Bus')?.fields
  expect(busFields(columns)).not.toContain('name')
  expect(busFields(sceneFields(definition, {}, true))).toContain('name')
  expect(
    busFields(sceneFields(definition, { vertexColor: { table: 'Bus', field: 'name' } })),
  ).toContain('name')
  expect(columns.find((table) => table.table === 'Branch')?.fields).toContain('ports.bus1')
  const plot = { table: 'Bus', field: 'Vm' }
  const monitored = plotScene(data, plot, settings, {})
  expect(monitored.marks).toMatchObject([
    { trace: 'Vm', interpolation: 'linear', width: settings.get('monitor.lineWidth') },
  ])
  // Shift and drag zooms to a span of time; a wheel turned off neither zooms nor pinches.
  expect(monitored.controls).toMatchObject({ gestures: { 'shift+primary': 'zoomBox' } })
  expect(
    plotScene(data, plot, reader({ 'monitor.wheelBehavior': 'off' }), {}).controls,
  ).toMatchObject({
    gestures: { wheel: 'none', pinch: 'none', 'shift+primary': 'zoomBox' },
  })
  // The Monitor's list names its monitors, so their axes show only ticks, and an exported plot
  // labels its value axis. Neither titles the time axis, whose last tick shows the unit.
  expect(monitored.space).toEqual({
    plot: { x: { unit: ' s' }, y: { label: null, minSpan: 0.01 } },
  })
  expect(plotScene(data, plot, settings, {}, 'Bus Vm').space).toEqual({
    plot: { x: { unit: ' s' }, y: { label: 'Bus Vm', minSpan: 0.01 } },
  })
  expect(plotScene(data, { table: 'Bus', field: 'Va' }, settings, {}).space).toMatchObject({
    plot: { y: { minSpan: 0.05 } },
  })
  expect(plotScene(data, { table: 'Branch', field: 'p1' }, settings, {}).space).toMatchObject({
    plot: { y: { minSpan: null } },
  })
})
it('joins sparse sampled mappings by ID with a stable whole-run domain', () => {
  using data = new Data('case').replace('Bus', [42, 99], { x: [0, 1], y: [0, 1] })
  using sampled = new Data('sample')
    .axis('time', 's')
    .replace('Bus', [42])
    .append('Bus', [0, 1], { Vm: [1, 2] })
  const styles = stylesOf(
    definition,
    { vertexSize: { table: 'Bus', field: 'Vm' } },
    [{ table: 'Bus', field: 'Vm', ids: [42], domain: [0, 10] }],
    () => sampled,
  )
  expect(styles[0]?.range).toEqual([0, 10])
  expect(styles[0]?.source).toEqual(['sample', 'Bus'])
  const drawing = {
    geographic: false,
    vertices: [{ table: 'Bus', position: ['x', 'y'] as [string, string] }],
    edges: [],
  }
  const scene = networkScene(data, drawing, reader(), LOOK, styles)
  const radius = (scene.marks![0] as { radius: Expr }).radius
  expect(JSON.stringify(radius)).toContain('sample')
  const results = {
    outputs: [{ table: 'Bus', field: 'Vm', ids: [42] }],
  } as unknown as Parameters<typeof sampledFields>[2]
  const both = {
    vertexSize: { table: 'Bus', field: 'Vm' },
    edgeColor: { table: 'Bus', field: 'Vm' },
  }
  expect(sampledFields(definition, both, results)).toEqual([['Bus', 'Vm']])
  expect(sampledFields(definition, both)).toEqual([])
})
it('gives each color mapped over a fixed range a legend when asked, as exports do', () => {
  const kv = { table: 'Bus', field: 'params.kv' }
  const ranged = { vertexColor: { ...kv, range: [0, 500] as const } }
  const legend = (mappings: Parameters<typeof stylesOf>[1], legends: boolean) =>
    stylesOf(definition, mappings, [], () => undefined, legends)[0]?.legend
  expect(legend(ranged, true)).toMatchObject({ title: expect.stringMatching(/^Bus /) })
  expect(legend(ranged, false)).toBeUndefined()
  // Without a range the colors have no fixed domain, which a legend needs.
  expect(legend({ vertexColor: kv }, true)).toBeUndefined()
  // A legend's mark carries it beside its colors.
  using data = new Data('case')
  const drawing = {
    geographic: false,
    vertices: [{ table: 'Bus', position: ['x', 'y'] as [string, string] }],
    edges: [],
  }
  const styles = stylesOf(definition, ranged, [], () => undefined, true)
  expect(networkScene(data, drawing, reader(), LOOK, styles).marks![0]).toHaveProperty('legend')
})
it('captions an export with the case name and the time, over no marks or grid', () => {
  expect(captionScene({}, 'IEEE39', 't = 1.00 s')).toMatchObject({
    space: { plane: { grid: 'off' } },
    marks: [],
    title: { text: 'IEEE39', subtitle: 't = 1.00 s', place: 'top-left' },
  })
})
it("frames whole case tables, and raises the highest mapped value a share of the case's span", () => {
  const vertices = [{ table: 'Bus', position: ['x', 'y'] as [string, string] }]
  const edges = [{ table: 'Line', ends: ['from', 'to'] as [string, string] }]
  const drawing = (geographic: boolean) => ({
    geographic,
    vertices,
    edges,
    metrics: { placed: geographic, extent: geographic ? 5 : 100, spacing: 0 },
  })
  /** The heights of the lowest and highest of `v`, raised a fifth of the span. */
  const raised = (data: Data, geographic: boolean) => {
    const scene = networkScene(data, drawing(geographic), reader({ 'network.height': 0.2 }), LOOK, [
      { table: 'Bus', field: 'v', placement: 'vertex', option: 'elevation', range: [0, 10] },
    ])
    const { elevation } = scene.marks!.find((mark) => 'vertices' in mark) as { elevation: Expr }
    const values = data.query({ of: 'Bus', select: { elevation } }).fields.elevation as Float64Array
    return [values[0], values.at(-1)]
  }
  // On the earth, 3° east and 4° north of each other near the equator: 5° of arc across.
  using earth = new Data('earth').replace('Bus', [1, 2], { x: [0, 3], y: [0, 4], v: [0, 10] })
  expect(JSON.parse(JSON.stringify(caseFit(earth, drawing(true))))).toEqual({
    tables: [
      ['earth', 'Bus'],
      ['earth', 'Line'],
    ],
  })
  const [ground, top] = raised(earth, true)
  expect(ground).toBe(0)
  expect(top).toBeCloseTo(1)
  expect(raised(earth, false)[1]).toBeCloseTo(20)
})

it('keeps voltage priority when partition colors are mapped, with one selectable bus layer', () => {
  using data = new Data('case')
    .replace('Bus', [1, 2, 3], { 'params.kv': [69, 345, 500], partition: [1, 1, 0] })
    .replace('Line', [1, 2], { from: reference('Bus', [1, 2]), to: reference('Bus', [2, 3]) })
  const drawing = {
    geographic: true,
    vertices: [{ table: 'Bus', position: ['x', 'y'] as [string, string] }],
    edges: [{ table: 'Line', target: 'Bus', ends: ['from', 'to'] as [string, string] }],
    metrics: {
      placed: true,
      extent: 5,
      spacing: 0.08,
      voltage: { low: 69, high: 500, foreground: 345 },
    },
  }
  const scene = networkScene(data, drawing, reader(), LOOK, [
    {
      table: 'Bus',
      field: 'partition',
      option: 'color',
      placement: 'vertex',
      categories: ['A', 'B'],
    },
  ])
  expect(scene.layout).toBe('none')
  expect(scene.marks!.map((mark) => mark.name)).toEqual(['Bus', 'Line', 'Bus.foreground'])
  const [bus, edge, top] = scene.marks!
  expect(top).toMatchObject({ pick: false, select: false, label: null, legend: null })
  expect(top!.color).toBe(bus!.color)
  expect(bus).toMatchObject({ radius: { units: 0.02 } })
  const priority = (edge as { priority: Expr }).priority
  expect(data.query({ of: 'Line', select: { priority } }).fields.priority).toEqual(
    Float64Array.of(345, 500),
  )
  expect(sceneFields({ ...definition, drawing })[0]?.fields).toContain('params.kv')
})

it('draws the map in its colors, then branches, then buses, and credits the map', () => {
  using data = new Data('case').replace('Bus', [1], { x: [0], y: [0] })
  const drawing = {
    geographic: true,
    vertices: [{ table: 'Bus', position: ['x', 'y'] as [string, string] }],
    edges: [{ table: 'Branch' }],
  }
  using sea = new Data('map:sea')
  const map: Background = {
    sources: [sea],
    marks: (colors) => [{ areas: ['map:sea', 'polygons'], color: colors.water }],
    attribution: '© the map',
  }
  const scene = networkScene(data, drawing, reader(), LOOK, [], map)
  const kinds = scene.marks!.map((mark) =>
    'areas' in mark ? 'areas' : 'vertices' in mark ? 'vertices' : 'edges',
  )
  expect(kinds).toEqual(['areas', 'edges', 'vertices'])
  expect(scene.marks![0]).toMatchObject({ color: LOOK.map.water })
  expect(scene.title).toEqual({ text: '', subtitle: '© the map', place: 'bottom-right' })
  expect(scene.space).toMatchObject({ earth: { grid: 'off' } })
  // Without a map, lines of longitude and latitude give the bearings, and nothing is credited.
  const bare = networkScene(data, drawing, reader(), LOOK, [])
  expect(bare.space).toMatchObject({ earth: { grid: 'lines' } })
  expect(bare.title).toBeNull()
  // The sun is placed at the time given, so every scene of one view is lit the same.
  expect(networkScene(data, drawing, reader(), LOOK, [], undefined, 1000).space).toMatchObject({
    earth: { daylight: 1000 },
  })
})

it('draws a case at the sizes the settings give, a vertex past its edges', () => {
  const drawing = {
    geographic: true,
    vertices: [{ table: 'Bus', position: ['x', 'y'] as [string, string] }],
    edges: [{ table: 'Line' }],
  }
  using data = new Data('case')
    .replace('Bus', [0, 1, 2], { value: Float64Array.of(0, 10, NaN) })
    .replace('Line', [0, 1, 2], { value: Float64Array.of(0, 10, NaN) })
  const sizes = (settings = reader()) => {
    const scene = networkScene(data, drawing, settings, LOOK, [])
    return {
      radius: (scene.marks![1] as { radius: number }).radius,
      width: (scene.marks![0] as { width: number }).width,
    }
  }
  const given = {
    radius: defaults['network.vertexRadius'],
    width: defaults['network.edgeWidth'],
  }
  expect(sizes()).toEqual(given)
  // A vertex is never narrower than its edges, whatever the two settings.
  const wide = reader({ 'network.vertexRadius': EDGE_WIDTH, 'network.edgeWidth': 3 * EDGE_WIDTH })
  expect(sizes(wide)).toEqual({ radius: 3 * EDGE_WIDTH, width: 3 * EDGE_WIDTH })

  // A mapped size spans the mark's own to three times it; a row without a value keeps its own.
  const scene = networkScene(data, drawing, reader(), LOOK, [
    { table: 'Bus', field: 'value', placement: 'vertex', option: 'radius', range: [0, 10] },
    { table: 'Line', field: 'value', placement: 'edge', option: 'width', range: [0, 10] },
  ])
  for (const [table, mark, channel] of [
    ['Bus', 1, 'radius'],
    ['Line', 0, 'width'],
  ] as const) {
    const spec = scene.marks![mark]!
    const expression = 'vertices' in spec ? spec.radius : 'edges' in spec ? spec.width : undefined
    if (!(expression instanceof Expr)) throw new Error('Expected a native size expression.')
    const values = data.query({ of: table, ids: [0, 1, 2], select: { size: expression } }).fields
      .size
    expect(Array.from(values as Float64Array)).toEqual([
      given[channel],
      3 * given[channel],
      given[channel],
    ])
  }
})
