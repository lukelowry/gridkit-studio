import { type Expr, field } from 'latkit'

import type { Drawing } from '../../protocol/document.js'
import type { SettingsReader } from '../../protocol/settings.js'

export interface NetworkSizes {
  readonly radius: number
  readonly width: number
}

/** CSS pixel sizes; the radius is at least the edge width, so a vertex shows past its edges. */
function networkSizes(settings: SettingsReader): NetworkSizes {
  const width = settings.get('network.edgeWidth')
  return { width, radius: Math.max(width, settings.get('network.vertexRadius')) }
}

/** Keep nominal voltage independent of the color or signal chosen for each mark. */
export function networkDefaults(drawing: Drawing, settings: SettingsReader) {
  const sizes = networkSizes(settings)
  const { voltage, spacing = 0 } = drawing.metrics ?? {}
  const kv = field('params.kv').fallback(0)
  function size(base: number, level: Expr | undefined, units: number, maximum: number) {
    if (!spacing) return base
    const minimum =
      voltage && level ? level.scale(0.25, maximum).domain(voltage.low, voltage.high) : 0.5
    return { units: spacing * units, atLeast: minimum, atMost: base }
  }

  return {
    sizes,
    foreground: voltage
      ? kv.ge(settings.get('network.transmissionLevel') || voltage.foreground)
      : undefined,
    edge(edge: Drawing['edges'][number]) {
      const level =
        voltage && edge.target === 'Bus' && edge.ends
          ? field('params.kv')
              .of(edge.ends[0])
              .fallback(0)
              .max(field('params.kv').of(edge.ends[1]).fallback(0))
          : undefined
      return { priority: level, width: size(sizes.width, level, 3 / 40, 1.5) }
    },
    vertex(table: string) {
      const level = voltage && table === 'Bus' ? kv : undefined
      return { priority: level, radius: size(sizes.radius, level, 1 / 4, 1.7) }
    },
  }
}
