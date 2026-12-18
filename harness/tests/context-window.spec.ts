import { expect, it } from 'vitest'
import { formatContextWindow, formatTokenCount } from '../src/context-window.ts'
import { contextWindowOf } from '../src/client/route.ts'

it('rounds context capacities to whole K/M units with no decimals', () => {
  expect(formatContextWindow(1_048_576)).toBe('1M')
  expect(formatContextWindow(262_144)).toBe('262K')
  expect(formatContextWindow(128_000)).toBe('128K')
  expect(formatContextWindow(999_600)).toBe('1M')
  expect(formatContextWindow(512)).toBe('512 tokens')
  for (const value of [1_500_000, 1048576, 262144, 128000]) expect(formatContextWindow(value)).not.toMatch(/\./)
  expect(formatTokenCount(1_500_000)).toBe('2M')
  expect(formatTokenCount(262_144)).toBe('262K')
})

it('still reads both legacy exact badges and compact K/M badges', () => {
  const model = (text: string) => ({ badge: { text, tone: 'neutral' } })
  expect(contextWindowOf(model('1048576 tokens'))).toBe(1048576)
  expect(contextWindowOf(model('1M'))).toBe(1_000_000)
  expect(contextWindowOf(model('262K'))).toBe(262_000)
})
