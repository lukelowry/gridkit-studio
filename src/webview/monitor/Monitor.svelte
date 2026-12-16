<script lang="ts">
  import { Playhead, type View } from 'latkit'
  import { onMount, tick } from 'svelte'

  import type { TimeRange } from '../../protocol/data.js'
  import { fieldKey } from '../../protocol/document.js'
  import type { Monitor, ViewState } from '../../protocol/messages.js'
  import { LatkitPage } from '../../rendering/page.svelte.js'
  import { ResultTiles } from '../../rendering/results.js'
  import { nativeTheme } from '../../rendering/theme.js'
  import { bridge } from '../bridge.js'
  import { createClock } from '../clock.js'
  import { imageOptions, picture, saveImage } from '../export/image.js'
  import { plotViews } from '../export/plots.js'
  import MonitorList, { LIST_WIDTH } from './MonitorList.svelte'
  import { monitorWindow, sameWindow, SETTLE_MS } from './plot.js'
  import Plot from './Plot.svelte'

  const page = new LatkitPage((error) => bridge.report(error))
  const fail = page.fail
  let viewState = $state.raw<ViewState>({})
  let t = $state(0)
  let chosenWindow = $state.raw<TimeRange>()
  let listWidth = $state(bridge.state<{ listWidth?: number }>({}).listWidth ?? LIST_WIDTH)
  let area = $state<HTMLElement>()
  let areaSize = $state<readonly [number, number]>([0, 0])
  const views = new Set<View>()
  let following = false
  let head: Playhead | undefined
  let stopReading: (() => void) | undefined
  let epoch: number | undefined
  const lifetime = new AbortController()
  let windowTimer: ReturnType<typeof setTimeout> | undefined
  const active = $derived(page.active)
  const results = $derived(viewState.results)
  const resultId = $derived(results?.id)
  const sources = $derived(resultId && new ResultTiles(resultId))
  let tiles = $state.raw(new Map<string, import('latkit').Tiles>())
  $effect(() => {
    const current = sources
    return () => {
      if (current) current.clear()
    }
  })
  $effect(() => {
    const current = sources
    const progress = results
    if (!current || !progress || !active) return
    let stale = false
    void Promise.all(
      shown.map(
        async (m) =>
          [
            JSON.stringify([current.results, m.table, m.field, m.id]),
            await current.field(progress, m.table, m.field, m.id),
          ] as const,
      ),
    ).then(
      (next) => {
        if (!stale) tiles = new Map(next)
      },
      (error) => {
        if (!stale) fail(error)
      },
    )
    return () => {
      stale = true
    }
  })
  const monitors = $derived(viewState.monitors ?? [])
  const shown = $derived(viewState.shown ?? [])
  /** Split plots sit side by side in a wide panel, as the Terminal splits in the bottom panel, and
   *  stack in a tall one. */
  const direction = $derived(areaSize[0] >= 2 * areaSize[1] ? 'row' : 'column')
  let previousWindow: TimeRange | undefined
  /** The window every plot shows, kept identical while equal: a new window moves each plot's
   *  camera, which restarts latkit's value fit. */
  const timeWindow = $derived.by(() => {
    const next = monitorWindow(results, chosenWindow ?? viewState.window)
    return (previousWindow = sameWindow(previousWindow, next) ? previousWindow! : next)
  })
  const clock = createClock(syncPlayback)

  $effect(() => bridge.save({ listWidth }))
  $effect(() => {
    if (!area) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) areaSize = [entry.contentRect.width, entry.contentRect.height]
    })
    observer.observe(area)
    return () => observer.disconnect()
  })

  /** The host coordinates webviews. Within this Monitor, every plot draws the same native clock. */
  function syncPlayback(at: number) {
    if (!head) {
      t = at
      return
    }
    const state = clock.state
    if (epoch !== state.epoch) head.pause()
    epoch = state.epoch
    head.span = state.span
    if (state.follow) {
      // Seeking a live head would restart its smoothing on every arriving batch.
      if (head.atEnd !== 'wait' || !following) {
        head.at = at
        head.atEnd = 'wait'
        head.play(1)
      }
      following = true
    } else {
      following = false
      head.atEnd = 'stop'
      head.at = at
      if (state.status === 'playing') head.play(state.rate)
      else head.pause()
    }
    t = head.at
  }
  function register(view: View): () => void {
    if (!head) {
      head = new Playhead()
      syncPlayback(clock.now())
      let reported = 0
      stopReading = head.on('at', (at) => {
        const now = performance.now()
        if (now - reported >= 250) {
          t = at
          reported = now
        }
      })
    }
    views.add(view)
    view.playhead = head
    return () => {
      view.playhead = null
      views.delete(view)
      if (!views.size) {
        stopReading?.()
        head?.destroy()
        head = undefined
      }
    }
  }
  /** Shows `monitor` and moves the keyboard to its plot. */
  async function open(monitor: Monitor) {
    bridge.send({ kind: 'showMonitor', monitor })
    await tick()
    // The plot appears once the extension shows it; wait a frame for its canvas.
    requestAnimationFrame(() =>
      area
        ?.querySelector<HTMLElement>(`[data-monitor="${CSS.escape(fieldKey(monitor))}"] canvas`)
        ?.focus(),
    )
  }
  /** Exports the plots as the Monitor shows them. */
  async function exportImage() {
    const gpu = page.gpu
    if (!gpu || !results || !sources || !viewState.uri || !viewState.summary || !area) return
    const options = imageOptions(viewState.exportSettings)
    const plots = await plotViews(
      viewState,
      results,
      gpu,
      timeWindow,
      [0, 0, 1, 1],
      lifetime.signal,
      {
        sources,
        theme: nativeTheme('monitor'),
        direction,
      },
    )
    try {
      const at = head?.at ?? clock.now()
      for (const { view } of plots.placed) view.at = at
      await saveImage(
        picture([area.clientWidth, area.clientHeight], plots.placed, options),
        viewState.uri,
        viewState.summary.name,
        'monitor',
        options,
        lifetime.signal,
      )
    } finally {
      plots.release()
    }
  }
  /** The Terminal's keys for its terminals, here for the monitors: Control+Page Up and Page Down
   *  (Command+Shift+[ and ] on macOS) show the previous or next, and Control+Shift+5 (Command+\)
   *  splits. */
  function keys(event: KeyboardEvent) {
    const mac = navigator.userAgent.includes('Mac')
    if (event.altKey || !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey))
      return
    const step = mac
      ? event.shiftKey && event.code === 'BracketLeft'
        ? -1
        : event.shiftKey && event.code === 'BracketRight'
          ? 1
          : 0
      : !event.shiftKey && event.key === 'PageUp'
        ? -1
        : !event.shiftKey && event.key === 'PageDown'
          ? 1
          : 0
    if (step) bridge.send({ kind: 'cycleMonitor', step })
    else if (
      mac
        ? !event.shiftKey && event.code === 'Backslash'
        : event.shiftKey && event.code === 'Digit5'
    )
      bridge.send({ kind: 'splitMonitor' })
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  /** Shows a zoom or pan at once, and reports it to the extension once it settles. */
  function changeWindow(range: TimeRange) {
    chosenWindow = range
    clearTimeout(windowTimer)
    windowTimer = setTimeout(() => bridge.send({ kind: 'window', bounds: range }), SETTLE_MS)
  }
  onMount(() => {
    const off = bridge.on((message) => {
      if (message.kind === 'state') {
        const previous = viewState
        viewState = message.state
        if (previous.results?.id !== viewState.results?.id || previous.window !== viewState.window)
          chosenWindow = undefined
      } else if (message.kind === 'action') {
        if (message.command === 'reloadView') void page.open()
        else if (message.command === 'fitAll') {
          // An unreported zoom or pan would otherwise replace the fit once sent.
          clearTimeout(windowTimer)
          chosenWindow = undefined
          bridge.send({ kind: 'window', bounds: monitorWindow(results) })
        } else if (message.command === 'exportImage') void exportImage().catch(fail)
      }
    })
    // Before the plots' own keys, which leave these alone.
    window.addEventListener('keydown', keys, { capture: true })
    const hooks = window as Window & { gridkitMonitor?: () => unknown }
    hooks.gridkitMonitor = () => ({
      views: views.size,
      monitors: monitors.length,
      shown: shown.length,
      direction,
      work: page.gpu?.work,
      resident: page.gpu?.resident,
      uploading: page.gpu?.uploading,
      plots: [...views].map((view) => ({
        ...view.stats,
        at: view.at,
        camera: view.camera,
      })),
    })
    bridge.ready()
    return () => {
      window.removeEventListener('keydown', keys, { capture: true })
      lifetime.abort()
      clock.stop()
      off()
      clearTimeout(windowTimer)
      page.destroy()
      delete hooks.gridkitMonitor
    }
  })
</script>

<div class="monitor">
  {#if !viewState.uri}
    <div class="c-empty monitor__empty"><p class="c-empty__text">Open a GridKit case.</p></div>
  {:else if !viewState.summary}
    <div class="c-empty monitor__empty"><p class="c-empty__text">Loading case…</p></div>
  {:else if !monitors.length}
    <div class="c-empty monitor__empty">
      <p class="c-empty__text">
        {results?.outputs.length === 0 && results.frames
          ? 'These results hold no signals.'
          : 'The case records no signals. Add signals to the mon lists of its elements.'}
      </p>
    </div>
  {:else}
    <div
      class="monitor__plots"
      class:monitor__plots--row={direction === 'row'}
      data-testid="monitor-plots"
      bind:this={area}
    >
      {#if !results}
        <div class="c-empty monitor__empty">
          <p class="c-empty__text">
            Open a solver with recorded samples or right-click a .solver.json and choose Run
            DynamicSimulation.
          </p>
        </div>
      {:else if page.gpu && sources}
        {#each shown as monitor (JSON.stringify( [results.id, monitor.table, monitor.field, monitor.id] ))}
          {@const source = tiles.get(
            JSON.stringify([results.id, monitor.table, monitor.field, monitor.id]),
          )}
          {#if source}
            <Plot
              {monitor}
              tiles={source}
              {viewState}
              gpu={page.gpu}
              {active}
              {timeWindow}
              {t}
              {clock}
              themeVersion={page.themeVersion}
              {register}
              onwindow={changeWindow}
              onerror={fail}
            />
          {/if}
        {/each}
      {/if}
    </div>
    <MonitorList
      {viewState}
      bind:width={listWidth}
      onshow={(monitor) => bridge.send({ kind: 'showMonitor', monitor })}
      onsplit={(monitor) => bridge.send({ kind: 'splitMonitor', monitor })}
      onunsplit={(monitor) => bridge.send({ kind: 'unsplitMonitor', monitor })}
      onopen={(monitor) => void open(monitor)}
    />
  {/if}
</div>

<style>
  .monitor {
    display: flex;
    block-size: 100%;
    min-block-size: 0;
    overflow: hidden;
  }

  .monitor__empty {
    flex: 1;
  }

  .monitor__plots {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-inline-size: 0;
    min-block-size: 0;
  }

  .monitor__plots--row {
    flex-direction: row;
  }

  /* Split plots are divided as split terminals are. */
  .monitor__plots :global(.plot + .plot) {
    border-block-start: 1px solid var(--color-border);
  }

  .monitor__plots--row :global(.plot + .plot) {
    border-block-start: 0;
    border-inline-start: 1px solid var(--color-border);
  }
</style>
