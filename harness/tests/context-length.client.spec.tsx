// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
import { ContextLength } from '../src/client/ContextLength.tsx'
import { contextWindowOf, formatContextWindow } from '../src/client/route.ts'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

const selection = { provider: 'codex', model: 'custom' }
const t = makeTranslate(zh)

it('shows only the selected route capacity when the host has no usage sample yet', () => {
  const groups = [
    { id: 'other', models: [{ id: 'custom', name: 'Other', contextWindow: 12_000 }] },
    { id: 'codex', models: [{ id: 'custom', name: 'Custom', badge: { text: '872K', tone: 'neutral' } }] },
  ]
  render(<ContextLength useProjection={() => undefined} selection={selection} groups={groups} t={t} />)
  expect(screen.getByText('— / 872K').parentElement?.title).toContain((872_000).toLocaleString())
  expect(screen.queryByRole('meter')).toBeNull()
})

it('pairs projected occupancy with host route capacity even before the catalog loads', () => {
  const read = (key: string) => key === 'contextPressure'
    ? { pressureTokens: 8500, projectedTokens: 5912, contextWindow: 1_000_000 }
    : undefined
  render(<ContextLength useProjection={read as UseProjection} selection={selection} groups={[]} t={t} />)
  expect(screen.getByText('~5.9K / 1M').parentElement?.title).toContain((5912).toLocaleString())
  expect(screen.getByText('0.6%')).toBeTruthy()
})

it('marks only a matching model capacity tag as redundant and displays a single ring', () => {
  const groups = [{ id: 'codex', models: [{ id: 'custom', name: 'Custom', badge: { text: '1M', tone: 'neutral' } }] }]
  const props = { useProjection: () => undefined, selection, groups, liveUsed: 95_800, t }
  const { rerender } = render(<ContextLength {...props} />)
  const meter = screen.getByRole('meter')
  expect(meter.hasAttribute('data-window-badge')).toBe(true)
  expect(meter.querySelectorAll('svg')).toHaveLength(1)
  expect(meter.textContent).toBe('9.6%~95.8K / 1M')
  rerender(<ContextLength {...props} liveWindow={128_000} />)
  expect(meter.hasAttribute('data-window-badge')).toBe(false)
  const otherBadge = { id: 'custom', name: 'Custom', contextWindow: 1_000_000, badge: { text: 'Free', tone: 'neutral' } }
  rerender(<ContextLength {...props} groups={[{ id: 'codex', models: [otherBadge] }]} />)
  expect(meter.hasAttribute('data-window-badge')).toBe(false)
})

it('uses the live engine limit when it differs from the advertised maximum', () => {
  const groups = [{ id: 'codex', models: [{ id: 'custom', name: 'Model', contextWindow: 1_000_000 }] }]
  render(<ContextLength useProjection={() => undefined} selection={selection} groups={groups} liveWindow={128_000} t={t} />)
  expect(screen.getByText('— / 128K')).toBeTruthy()
})

it('prioritizes live readings and never displays negative remaining space after an overrun', () => {
  const read = () => ({ projectedTokens: 900, contextWindow: 2000 })
  const props = { useProjection: read as UseProjection, selection, groups: [], liveWindow: 128_000, t }
  const { rerender } = render(<ContextLength {...props} liveUsed={32_000} />)
  expect(screen.getByText('25%')).toBeTruthy()
  expect(screen.getByText('~32K / 128K')).toBeTruthy()
  expect(screen.getByRole('meter').title).toContain((96_000).toLocaleString())
  rerender(<ContextLength {...props} liveUsed={130_000} />)
  expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('100')
  expect(screen.getByRole('meter').title).toContain('剩余约 0')
  rerender(<ContextLength {...props} liveUsed={0} />)
  expect(screen.getByText('0%')).toBeTruthy()
})

it('shows the token count independently of the limit and does not invent an occupancy', () => {
  render(<ContextLength useProjection={() => undefined} selection={selection} groups={[]} liveUsed={2750} t={t} />)
  expect(screen.getByText('~2.8K / —')).toBeTruthy()
  expect(screen.queryByRole('meter')).toBeNull()
})

it('preserves exact non-round limits and ignores unrelated badges', () => {
  const model = { id: 'custom', name: 'Custom' }
  expect(contextWindowOf({ ...model, badge: { tone: 'neutral', text: formatContextWindow(131_072) } })).toBe(131_072)
  expect(contextWindowOf({ ...model, badge: { tone: 'info', text: '1M' } })).toBeUndefined()
  expect(contextWindowOf({ ...model, badge: { tone: 'neutral', text: 'Free' } })).toBeUndefined()
  const { container } = render(<ContextLength useProjection={() => undefined} selection={selection} groups={[]} t={t} />)
  expect(container.textContent).toBe('')
})
