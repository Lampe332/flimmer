/** Icons only the touch player needs, drawn like components/Icon.tsx (24 grid, round 1.9 strokes). */
const PATHS = {
  lock: ['M6 11h12v9H6z', 'M8.5 11V7.5a3.5 3.5 0 0 1 7 0V11'],
  unlock: ['M6 11h12v9H6z', 'M8.5 11V7.5a3.5 3.5 0 0 1 6.8-1.2'],
  speed: ['M4.6 17.5a8.5 8.5 0 1 1 14.8 0', 'M12 14l3.8-4.6', 'M12 14h.01'],
  list: ['M4 6h11', 'M4 12h7', 'M4 18h7', 'M15 12.5v6l5-3z'],
  fill: ['M3 6h18v12H3z', 'M8 9.5 5.8 12 8 14.5', 'M16 9.5l2.2 2.5L16 14.5'],
  fit: ['M3 6h18v12H3z', 'M6.2 9.5 8.4 12l-2.2 2.5', 'M17.8 9.5 15.6 12l2.2 2.5'],
  minus: ['M6 12h12'],
} as const
export type TouchIconName = keyof typeof PATHS

export default function TouchIcon({ name, size = 24 }: { name: TouchIconName; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}
