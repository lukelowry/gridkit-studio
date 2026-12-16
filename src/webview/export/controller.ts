import { type Gpu, type Placed, type Rect, Shot, View } from 'latkit'

import { caseStem, formatTime } from '../../protocol/format.js'
import type { ExportStatus, Results, ViewState } from '../../protocol/messages.js'
import { reader } from '../../protocol/settings.js'
import { openGpu } from '../../rendering/load.js'
import { NetworkData } from '../../rendering/network/data.js'
import { mapOf } from '../../rendering/network/geography.js'
import {
  caseFit,
  daylightOf,
  recordedFields,
  sampledFields,
  sceneFields,
  sceneOf,
} from '../../rendering/network/scene.js'
import { ResultTiles } from '../../rendering/results.js'
import { captionScene } from '../../rendering/scenes.js'
import { nativeTheme, networkLook } from '../../rendering/theme.js'
import { bridge } from '../bridge.js'
import { imageOptions, saveImage } from './image.js'
import { plotViews } from './plots.js'
import { type ExportJob, exportVideo, framed, outputSize, videoTimes } from './video.js'

/** The caption band's height in CSS pixels: a title and a subtitle line. */
const CAPTION_HEIGHT = 64

interface Composition {
  readonly placed: Placed[]
  readonly size: readonly [number, number]
  seek(at: number): void
  release(): void
}

/** The views of `job`, each in its region of the frame, under a caption band if it has one. */
async function compose(
  job: ExportJob,
  state: ViewState,
  results: Results,
  gpu: Gpu,
  signal: AbortSignal,
): Promise<Composition> {
  const summary = state.summary!
  const definition = summary.definition
  const settings = reader(state.settings)
  const style = job.settings
  const themeOf = (kind: 'network' | 'monitor') => nativeTheme(kind, style['export.theme'])
  const caseRows = new NetworkData({ results: results.id })
  const feed = new ResultTiles(results.id)
  /** Every view made, each destroyed once with the composition. */
  const views: View[] = []
  const placed: Placed[] = []
  const release = () => {
    for (const view of views) view.destroy()
    feed.clear()
    caseRows.destroy()
  }
  try {
    const size = outputSize(job)
    const width = size[0] / style['export.scale']
    const height = size[1] / style['export.scale']
    const band = style['export.caption'] ? Math.min(0.5, CAPTION_HEIGHT / height) : 0
    const title = caseStem(summary.name)
    const time = (at: number) => `t = ${formatTime(at, results.domain)} s`
    // The caption takes the background of the first view, which it sits above.
    const captionTheme = themeOf(job.views[0] ?? 'network')
    let caption: View | undefined
    if (band) {
      caption = await View.create(null, captionScene(captionTheme, title, time(job.timeRange[0])), {
        gpu,
        signal,
      })
      views.push(caption)
      placed.push({ view: caption, region: [0, 0, 1, band] })
    }
    // A video's plots span the video, and an image's the Monitor's window.
    const window = job.format === 'video' ? job.timeRange : (videoTimes(state) ?? results.domain)
    const fill: Rect = [0, band, 1, 1 - band]
    for (const [index, kind] of job.views.entries()) {
      const share = 1 / job.views.length
      const region: Rect =
        job.layout === 'row'
          ? [index * share, fill[1], share, fill[3]]
          : [0, fill[1] + index * share * fill[3], 1, share * fill[3]]
      if (kind === 'monitor') {
        const lanes = await plotViews(state, results, gpu, window, region, signal, {
          sources: feed,
          theme: themeOf('monitor'),
          direction: region[2] * width >= 2 * region[3] * height ? 'row' : 'column',
        })
        placed.push(...lanes.placed)
        views.push(...lanes.placed.map(({ view }) => view))
        continue
      }
      const selection = sceneFields(definition, state.mappings, settings.get('network.labels'))
      await caseRows.ensure(selection, signal)
      const data = caseRows.data
      const background = await mapOf(settings, definition.drawing.geographic, signal)
      const framing = await bridge.request('framing', { uri: summary.uri }, signal)
      const fields = sampledFields(definition, state.mappings, results)
      const tiles = await Promise.all(
        fields.map(([table, field]) => feed.field(results, table, field)),
      )
      const display = framing
        ? reader({ ...state.settings, 'network.projection': framing.projection })
        : settings
      const scene = sceneOf(
        data,
        definition,
        display,
        networkLook(settings, style['export.theme']),
        {
          mappings: state.mappings,
          outputs: recordedFields(fields, results),
          sampled: feed.source,
          background,
          daylight: daylightOf(settings.get('map.daylight')),
          legends: style['export.legend'],
        },
      )
      const viewport = [region[2] * width, region[3] * height] as const
      // The user's framing in the Network if there is one, else the whole case.
      const view = await View.create(null, scene, {
        gpu,
        signal,
        sources: [data, ...background.sources, ...tiles],
        ...(framing && { camera: framed(framing, viewport) }),
      })
      views.push(view)
      view.orbit = framing?.orbit ?? settings.get('network.orbit')
      if (!framing) {
        view.camera = { pitch: settings.get('network.tilt') }
        void view.fit(caseFit(data, definition.drawing), { signal }).catch(bridge.report)
      }
      placed.push({ view, region })
      signal.throwIfAborted()
    }
    const captionView = caption
    return {
      placed,
      size,
      release,
      seek(at) {
        for (const view of views) view.at = at
        // The subtitle follows the time each frame shows.
        if (captionView) captionView.scene = captionScene(captionTheme, title, time(at))
      },
    }
  } catch (error) {
    release()
    throw error
  }
}

/** Renders `job` to a file, owning every resource: the results lease, the GPU and the file. Reports
 *  progress from when the file is chosen. Resolves with the saved path, or null if cancelled. */
export async function renderExport(
  job: ExportJob,
  state: ViewState,
  signal: AbortSignal,
  progress: (status: ExportStatus) => void,
): Promise<string | null> {
  if (!state.summary || !state.uri || !state.results) throw new Error('No results to export.')
  let gpu: Gpu | undefined
  let results: Results | undefined
  let composition: Composition | undefined
  let file: number | null = null
  let saved: string | null = null
  let output: WritableStream<Uint8Array> | undefined
  try {
    results = await bridge.request('share', { results: state.results.id }, signal)
    const leased = { ...state, results }
    const name = `${caseStem(state.summary.name)}.mp4`
    if (job.format === 'video') {
      file = await bridge.request('exportOpen', { uri: state.uri, name }, signal)
      if (file === null) return null
      progress({ name, done: 0, total: 1 })
    }
    gpu = await openGpu()
    signal.throwIfAborted()
    composition = await compose(job, leased, results, gpu, signal)
    const { placed, size, seek } = composition
    const options = imageOptions(job.settings)
    const shot = new Shot(size, {
      views: placed,
      scale: options.scale,
      transparent: job.format === 'image' && options.transparent,
      capture: job.format === 'image' ? 'still' : 'now',
    })
    if (file === null) {
      seek(job.timeRange[0])
      return await saveImage(
        shot,
        state.uri,
        state.summary.name,
        job.views.join('-'),
        options,
        signal,
      )
    }
    const handle = file
    // Encoded bytes go to the file as they are produced, one write at a time.
    output = new WritableStream<Uint8Array>({
      write: (bytes) => bridge.request('exportWrite', { file: handle, bytes }),
      async close() {
        saved = await bridge.request('exportClose', { file: handle })
        file = null
      },
      async abort() {
        await bridge.request('exportClose', { file: handle, abort: true })
        file = null
      },
    })
    await exportVideo(job, shot, output, seek, signal, (status) => progress({ name, ...status }))
    return saved
  } catch (error) {
    if (output && !output.locked) await output.abort(error).catch(() => {})
    throw error
  } finally {
    composition?.release()
    gpu?.destroy()
    if (file !== null) await bridge.request('exportClose', { file, abort: true }).catch(() => {})
    if (results) await bridge.request('unshare', { results: results.id }).catch(() => {})
  }
}
