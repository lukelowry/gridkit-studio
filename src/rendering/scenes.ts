import { field, type Gestures, type Scene, type Source, type Theme } from 'latkit'

import type { Monitor } from '../protocol/messages.js'
import type { SettingsReader } from '../protocol/settings.js'

/** Gestures for each Wheel behavior setting; other inputs keep latkit's defaults. A trackpad pinch
 *  arrives as the wheel with Control held. */
const WHEEL: Record<'wheel' | 'trackpad' | 'modifier' | 'off', Gestures> = {
  wheel: {},
  trackpad: { wheel: 'pan', 'control+wheel': 'zoom', 'meta+wheel': 'zoom' },
  modifier: { wheel: 'none', 'control+wheel': 'zoom', 'meta+wheel': 'zoom' },
  off: { wheel: 'none', pinch: 'none' },
}

export function controls(
  settings: SettingsReader,
  kind: 'network' | 'monitor',
  gestures: Gestures = {},
) {
  return {
    keyboard: true,
    gestures: { ...WHEEL[settings.get(`${kind}.wheelBehavior`)], ...gestures },
    motion:
      settings.get(`${kind}.motion`) === 'system' &&
      typeof document !== 'undefined' &&
      document.body.classList.contains('vscode-reduce-motion')
        ? ('reduced' as const)
        : settings.get(`${kind}.motion`),
    pickRadius: settings.get(`${kind}.pickingDistance`),
  }
}

/** Minimum automatic voltage ranges, in per unit and radians. */
const voltageSpans = new Map([
  ['Vm', 0.01],
  ['Va', 0.05],
])

/** A plot of `monitor`'s traces, colored by `series`. The axes show only ticks, since the Monitor
 *  lists each monitor's name. Exports pass `name` to label the value axis. */
export function plotScene(
  source: Source,
  monitor: Monitor,
  settings: SettingsReader,
  theme: Theme,
  name?: string,
): Scene {
  return {
    space: {
      plot: {
        x: { unit: ' s' },
        y: {
          label: name ?? null,
          minSpan: (monitor.table === 'Bus' && voltageSpans.get(monitor.field)) || null,
        },
      },
    },
    theme,
    ease: 0,
    // Shift and drag zooms to a span of time, which becomes the Monitor's window.
    controls: controls(settings, 'monitor', { 'shift+primary': 'zoomBox' }),
    marks: [
      {
        lines: [source.name, monitor.table],
        trace: monitor.field,
        name: monitor.field,
        color: field('series').colormap(settings.get('monitor.colormap')),
        width: settings.get('monitor.lineWidth'),
        interpolation: settings.get('monitor.interpolation') === 'step' ? 'stepAfter' : 'linear',
      },
    ],
  }
}

/** The band above an export: the case's name, and the time as its subtitle. */
export function captionScene(theme: Theme, text: string, subtitle: string): Scene {
  return {
    space: { plane: { grid: 'off' } },
    theme,
    ease: 0,
    marks: [],
    title: { text, subtitle, place: 'top-left' },
  }
}
