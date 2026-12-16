/** Icon glyphs on a 16-unit grid, drawn with one shared stroke. */

const GLYPHS = {
  close: ['M4 4l8 8M12 4l-8 8'],
  split: ['M2.5 3.5h11v9h-11z', 'M8 3.5v9'],
  /** Mapped onto the Network. */
  mapped: ['M8 2.75c2.4 2.9 3.75 4.95 3.75 6.75a3.75 3.75 0 0 1-7.5 0c0-1.8 1.35-3.85 3.75-6.75z'],
} satisfies Record<string, readonly string[]>

export type IconName = keyof typeof GLYPHS

/** SVG markup, hidden from assistive technology since its control carries the name. */
export function icon(name: IconName): string {
  const shapes = GLYPHS[name].map((path) => `<path d="${path}"/>`).join('')
  return `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes}</svg>`
}
