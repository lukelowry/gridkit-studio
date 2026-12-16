import { Playhead, type View } from 'latkit'

import { createClock } from '../webview/clock.js'

/** The host synchronizes pages. One native playhead drives every canvas on a page. */
export function createPlayback(report?: (at: number) => void) {
  const views = new Set<View>()
  let following = false
  let head: Playhead | undefined
  let stopReading: (() => void) | undefined
  let epoch: number | undefined
  const clock = createClock(syncPlayback)
  function syncPlayback(at: number) {
    if (!head) {
      report?.(at)
      return
    }
    const state = clock.state
    if (epoch !== state.epoch) {
      head.pause()
      following = false
    }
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
    report?.(head.at)
  }
  function register(view: View): () => void {
    if (!head) {
      head = new Playhead()
      syncPlayback(clock.now())
      let reported = 0
      if (report)
        stopReading = head.on('at', (at) => {
          const now = performance.now()
          if (now - reported >= 250) {
            report?.(at)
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
        following = false
      }
    }
  }

  return { views, register, clock, now: () => head?.at ?? clock.now() }
}
