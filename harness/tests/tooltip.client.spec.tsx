import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { placeTooltip } from '../src/client/Tooltip.tsx'

it('keeps the native tooltip surface and transform placement', () => {
  const css = readFileSync(new URL('../src/client/Tooltip.module.css', import.meta.url), 'utf8')
  expect(css).toContain('z-index: 100;')
  expect(css).toContain('background: var(--dsw-alias-tooltip-bg);')
  expect(css).toContain('color: var(--dsw-alias-tooltip-label);')
  expect(css).toContain("data-side='top'] { transform: translate(-50%, -100%); }")
  expect(css).toContain("data-side='bottom'] { transform: translateX(-50%); }")
  expect(css).toContain("data-align='end'] { transform: translateX(-100%); }")
  expect(css).not.toContain('text-align: left')
})

it('places a centered top bubble above the anchor with the native 8px gap', () => {
  const placement = placeTooltip({
    anchor: { left: 100, right: 160, top: 700, bottom: 728 }, width: 160, height: 28,
    viewportWidth: 1000, viewportHeight: 800, side: 'top', align: 'center', gap: 8,
  })
  expect(placement).toMatchObject({ side: 'top', left: 50, top: 664, width: 160, height: 28, overflow: false })
})
