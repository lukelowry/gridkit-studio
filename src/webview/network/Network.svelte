<!-- The Network: the case on a latkit canvas, with projection and orbit controls. The canvas
  view is destroyed while the page is hidden and reopens at its last camera. -->
<script lang="ts">
  import type { Camera, Scene, Source } from 'latkit'
  import { onMount } from 'svelte'

  import type { Entity } from '../../protocol/document.js'
  import type { ViewState } from '../../protocol/messages.js'
  import { reader, TILTED } from '../../protocol/settings.js'
  import type { CanvasView } from '../../rendering/canvas.js'
  import { bindInteractions } from '../../rendering/interactions.js'
  import LatkitCanvas from '../../rendering/LatkitCanvas.svelte'
  import { type Background, mapKey, mapOf, NO_MAP } from '../../rendering/network/geography.js'
  import {
    caseFit,
    daylightOf,
    recordedFields,
    sampledFields,
    sceneOf,
  } from '../../rendering/network/scene.js'
  import { type LoadedCase, NetworkView } from '../../rendering/network/view.js'
  import { LatkitPage } from '../../rendering/page.svelte.js'
  import { createPlayback } from '../../rendering/playback.js'
  import { ResultTiles } from '../../rendering/results.js'
  import { networkLook } from '../../rendering/theme.js'
  import { bridge } from '../bridge.js'
  import { imageOptions, saveImage, viewShot } from '../export/image.js'
  import { contextOf, nativeMenu } from '../menu.js'
  import Icon from '../ui/Icon.svelte'

  const PROJECTIONS = [
    ['Flat', 'projection-flat'],
    ['Tilt', 'projection-tilt'],
    ['Globe', 'projection-globe'],
  ] as const
  type Projection = (typeof PROJECTIONS)[number][0]

  interface CaseCamera {
    readonly uri?: string
    readonly camera?: Camera
  }

  const mark = (name: string) => {
    if (!performance.getEntriesByName(name).length) performance.mark(name)
  }
  mark('canvas:boot')

  const keyOf = (entities: readonly Entity[]) =>
    JSON.stringify(entities.map(({ table, id }) => [table, id]))

  const page = new LatkitPage((error) => {
    busy = false
    bridge.report(error, { view: 'network', phase: 'draw' })
  })
  const fail = page.fail
  const cases = new NetworkView()
  const { clock, register } = createPlayback()
  const lifetime = new AbortController()

  let viewState = $state.raw<ViewState>({})
  let loadedCase = $state.raw<LoadedCase>()
  let canvasView = $state.raw<CanvasView>()
  let background = $state.raw<Background>(NO_MAP)
  let busy = $state(true)
  let feed = $state.raw<ResultTiles>()
  let tiles = $state.raw<Source[]>([])
  $effect(() => {
    const current = feed
    const fields = sampled
    if (!active) return
    if (!current || !fields.length || !results) {
      if (tiles.length) tiles = []
      return
    }
    const progress = results
    let obsolete = false
    void Promise.all(fields.map(([table, name]) => current.field(progress, table, name))).then(
      (next) => {
        if (
          !obsolete &&
          (tiles.length !== next.length || next.some((tile, i) => tiles[i] !== tile))
        )
          tiles = next
      },
      (error) => {
        if (!obsolete) fail(error)
      },
    )
    return () => {
      obsolete = true
    }
  })
  let previousCamera = $state.raw<CaseCamera>()

  let closed = false
  let framingTimer: ReturnType<typeof setTimeout> | undefined
  /** Selection keys: the one shown, and the last one made in this view. */
  let shownSelection = ''
  let selectedHere = ''
  /** What the map shown was read from; a newer read replaces it only while this matches. */
  let backgroundKey = ''
  const active = $derived(page.active)
  const preferences = $derived(viewState.settings)
  const settings = $derived(reader(preferences))
  const results = $derived(viewState.results)
  const outputs = $derived(results?.outputs)
  const recorded = $derived(!!results?.frames)
  const selection = $derived(viewState.networkSelection)
  const geographic = $derived(!!loadedCase?.summary.definition.drawing.geographic)
  const tilt = $derived(settings.get('network.tilt'))
  const projection = $derived<Projection>(
    geographic && settings.get('network.projection') === 'globe'
      ? 'Globe'
      : tilt > 0
        ? 'Tilt'
        : 'Flat',
  )
  // Read once per toggle: a time that changed on every rebuild would redraw the scene every time.
  const daylightOn = $derived(settings.get('map.daylight'))
  const daylight = $derived(daylightOf(daylightOn))
  const sampled = $derived(
    loadedCase && outputs && recorded
      ? sampledFields(loadedCase.summary.definition, loadedCase.mappings, { outputs })
      : [],
  )
  let ranges: ReturnType<typeof recordedFields> = []
  const mappedOutputs = $derived.by(
    () => (ranges = recordedFields(sampled, sampled.length ? results : undefined, ranges)),
  )
  const scene = $derived.by((): Scene | undefined => {
    void page.themeVersion
    if (!loadedCase) return undefined
    const { data, summary, mappings, labels } = loadedCase
    const display =
      labels === settings.get('network.labels')
        ? settings
        : reader({ ...preferences, 'network.labels': labels })
    return sceneOf(data, summary.definition, display, networkLook(settings), {
      mappings,
      outputs: mappedOutputs,
      sampled: (table, name) => {
        void tiles
        return feed?.source(table, name)
      },
      legends: true,
      background,
      daylight,
    })
  })
  const sources = $derived.by((): Source[] => {
    return loadedCase ? [loadedCase.data, ...background.sources, ...tiles] : []
  })
  /** The camera a new view opens at: the last view's, else the one saved for this case. Without
   *  either, the view fits the whole case. */
  const camera = $derived.by(() => {
    const saved = previousCamera ?? bridge.state<CaseCamera>({})
    return saved.uri === viewState.uri ? saved.camera : undefined
  })

  /** At most every 200 ms: saves the camera to reopen at, and sends the framing so exports match
   *  what the user saw. A hidden canvas reports nothing. */
  function scheduleFraming() {
    if (framingTimer) return
    framingTimer = setTimeout(() => {
      framingTimer = undefined
      if (!canvasView) return
      const { view, canvas } = canvasView
      const size = [canvas.clientWidth, canvas.clientHeight]
      if (!size[0] || !size[1]) return
      const { camera } = view
      bridge.save({ uri: viewState.uri, camera } satisfies CaseCamera)
      bridge.send({ kind: 'framing', framing: { camera, size } })
    }, 200)
  }

  /** Fits a new view to the whole case unless it opened at a saved camera. */
  function ready(opened: CanvasView) {
    const { view, canvas } = opened
    const uri = viewState.uri
    if (!camera && loadedCase)
      opened.fit(caseFit(loadedCase.data, loadedCase.summary.definition.drawing))
    previousCamera = undefined
    shownSelection = ''
    selectedHere = ''
    canvasView = opened
    const detach = register(view)
    const stop = bindInteractions(view, canvas, {
      select(element) {
        selectedHere = keyOf(element ? [element] : [])
        bridge.send({ kind: 'select', element })
      },
      open: (element) => bridge.send({ kind: 'open', element }),
      menu: (point, element) => nativeMenu(canvas, point, contextOf(viewState, 'network', element)),
      camera: scheduleFraming,
      error: fail,
    })
    // Report framing only after the first fit; until then the view shows only its background.
    const resizing = new ResizeObserver(scheduleFraming)
    void opened.framed().then(() => {
      if (canvasView === opened) resizing.observe(canvas)
    })
    return () => {
      previousCamera = { uri, camera: view.camera }
      stop()
      detach()
      resizing.disconnect()
      clearTimeout(framingTimer)
      framingTimer = undefined
      if (canvasView === opened) canvasView = undefined
    }
  }

  function markRendered() {
    mark('canvas:frame')
    busy = false
  }

  /** Reads the map the settings choose, unless it is the one shown. Its colors follow the theme
   *  through the scene, so a theme change reads nothing. */
  async function loadBackground() {
    const key = mapKey(settings, geographic)
    if (backgroundKey === key) return
    backgroundKey = key
    try {
      const next = await mapOf(settings, geographic, lifetime.signal)
      if (backgroundKey === key && !closed) background = next
    } catch (error) {
      if (backgroundKey === key && !closed) {
        backgroundKey = ''
        fail(error)
      }
    }
  }

  $effect(() => {
    // Let the fitted case draw before adding the geographic backdrop.
    if (!busy) void loadBackground()
  })
  $effect(() => {
    if (canvasView) canvasView.view.orbit = settings.get('network.orbit')
  })
  // Setting only the pitch keeps any pending fit.
  $effect(() => {
    if (canvasView) canvasView.view.camera = { pitch: tilt }
  })
  // Show the selection, and frame it unless it was picked in this view.
  $effect(() => {
    if (!canvasView || !loadedCase) return
    const data = loadedCase.data.name
    const entities = selection ?? []
    const key = keyOf(entities)
    const local = key === selectedHere
    selectedHere = ''
    if (key === shownSelection) return
    shownSelection = key
    if (local) return
    canvasView.view.selection = entities.map((entity) => ({
      data,
      table: entity.table,
      ids: [entity.id],
    }))
    if (entities[0]) canvasView.fit({ reveal: { data, ...entities[0] } })
  })
  onMount(() => {
    const off = bridge.on((message) => {
      if (message.kind === 'state') {
        const previous = viewState
        viewState = message.state
        if (previous.uri !== viewState.uri) {
          loadedCase = undefined
          cases.clear()
        }
        if (previous.uri !== viewState.uri || previous.results?.id !== viewState.results?.id) {
          feed?.clear()
          feed = viewState.results ? new ResultTiles(viewState.results.id) : undefined
          tiles = []
        }
        const next = viewState.summary
        if (viewState.stale) cases.cancel()
        const labels = settings.get('network.labels')
        if (
          next &&
          !viewState.stale &&
          (next !== previous.summary ||
            previous.stale ||
            viewState.mappings !== previous.mappings ||
            labels !== reader(previous.settings).get('network.labels'))
        ) {
          void cases
            .prepare(next, viewState.mappings, labels)
            .then((prepared) => {
              if (!prepared || closed || viewState.stale) return
              loadedCase = prepared
              mark('canvas:data')
            })
            .catch(fail)
        }
        if (!viewState.summary && viewState.error) {
          cases.clear()
          loadedCase = undefined
          busy = false
        }
      } else if (message.kind === 'action') {
        if (message.command === 'reloadView') void page.open()
        else if (message.command === 'fitAll' && canvasView && loadedCase)
          canvasView.fit(caseFit(loadedCase.data, loadedCase.summary.definition.drawing))
        else if (message.command === 'exportImage' && canvasView && loadedCase && viewState.uri) {
          const [exported, uri, name] = [canvasView, viewState.uri, loadedCase.summary.name]
          const options = imageOptions(viewState.exportSettings)
          // Wait for the first fit, so the image is never just the background.
          void exported
            .framed()
            .then(() =>
              saveImage(
                viewShot(exported.view, options),
                uri,
                name,
                'network',
                options,
                lifetime.signal,
              ),
            )
            .catch(fail)
        }
      }
    })
    const hooks = window as Window & {
      gridkitLifecycle?: () => unknown
      gridkitStats?: () => unknown
      gridkitSample?: (field: string, bus: number) => Promise<unknown>
      gridkitSelection?: () => unknown
      gridkitLocate?: (entity: Entity) => unknown
      gridkitLose?: () => void
    }
    hooks.gridkitLifecycle = () => ({
      visible: page.visible,
      hidden: document.hidden,
      summary: loadedCase?.summary.version,
      rows: loadedCase?.summary.fingerprint,
      view: !!canvasView,
      gpu: !!page.gpu,
    })
    hooks.gridkitStats = () => {
      const gpu = page.gpu
      if (!canvasView || !gpu) return undefined
      const { view } = canvasView
      return {
        ...view.stats,
        complete: view.complete,
        waiting: view.waiting,
        space: view.scene.space,
        work: gpu.work,
        resident: gpu.resident,
        uploading: gpu.uploading,
        lost: gpu.lost,
        at: view.at,
        requestedAt: clock.now(),
        covered: view.complete,
        recordings: tiles.length,
        mappings: loadedCase?.mappings,
      }
    }
    hooks.gridkitSelection = () =>
      canvasView && {
        entities: canvasView.view.selection.flatMap((group) =>
          group.ids.map((id) => ({ table: group.table, id })),
        ),
        camera: canvasView.view.camera,
      }
    hooks.gridkitSample = async (field, bus) => {
      const opened = canvasView
      if (!opened) return null
      const { view } = opened
      // complete describes the last frame. A replacement source may still need its first draw.
      await view.done({ signal: opened.lifetime })
      const source = feed?.source('Bus', field)
      if (!source) return null
      const snapshot = view.snapshot(source.name)
      try {
        return snapshot?.get('Bus', bus, field, { at: view.at }) ?? null
      } finally {
        snapshot?.destroy()
      }
    }
    hooks.gridkitLocate = (entity) =>
      canvasView && loadedCase
        ? canvasView.view.screenOf(
            { data: loadedCase.data.name, ...entity },
            { signal: canvasView.lifetime },
          )
        : null
    // Simulates a GPU reset, so tests can check that the Network keeps drawing.
    hooks.gridkitLose = () => page.gpu?.lose()
    bridge.ready()
    return () => {
      closed = true
      lifetime.abort()
      off()
      clock.stop()
      feed?.clear()
      cases.clear()
      page.destroy()
    }
  })
</script>

<main class="canvas-host" aria-busy={busy}>
  {#if page.gpu && scene}
    <LatkitCanvas
      gpu={page.gpu}
      interactivePixelRatio={(loadedCase?.summary.counts.Bus ?? 0) >= 10000 ? 0.75 : 1}
      {scene}
      {sources}
      {active}
      {camera}
      onready={ready}
      ondrawn={markRendered}
      onerror={fail}
      label="Network view. Right-click an element for actions."
    />
  {/if}
  {#if busy}
    <div class="canvas-host__fallback c-empty" role="status">
      <p class="c-empty__text">Loading case…</p>
    </div>
  {/if}
  <div class="toolbar" data-testid="view-toolbar" role="toolbar" aria-label="Network display">
    {#each PROJECTIONS as [label, glyph] (label)}
      <button
        class="c-icon-btn"
        aria-label={label}
        title={label}
        aria-pressed={label === projection}
        disabled={label === 'Globe' && !geographic}
        onclick={() =>
          bridge.send({
            kind: 'display',
            values: {
              'network.projection': label === 'Globe' ? 'globe' : 'mercator',
              'network.tilt': label === 'Tilt' ? TILTED : 0,
            },
          })}
      >
        <Icon name={glyph} />
      </button>
    {/each}
    <button
      class="c-icon-btn"
      aria-label="Orbit"
      title="Orbit"
      aria-pressed={settings.get('network.orbit') !== 0}
      onclick={() =>
        bridge.send({
          kind: 'display',
          values: { 'network.orbit': settings.get('network.orbit') ? 0 : 8 },
        })}
    >
      <Icon name="orbit" />
    </button>
  </div>
</main>
