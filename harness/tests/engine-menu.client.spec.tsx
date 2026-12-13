// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { EnginePane, EngineRow, type EnginePaneProps, type EngineRowProps } from '../src/client/EngineMenu.tsx'
import { ComposerContext, SessionRouteLabel, type SessionRouteLabelProps } from '../src/client/SessionRouteLabel.tsx'
import { en, zh } from '../src/client/locales.ts'
import type { ModelCatalogSnapshot } from '../src/client/route.ts'

afterEach(cleanup)

const engines = [
  { id: 'deepseek-harness', name: 'DeepSeek Harness', provider: 'deepseek-official', model: 'deepseek-chat' },
  { id: 'claude-code', name: 'Claude Code', provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' },
]

const catalog: ModelCatalogSnapshot = {
  groups: [{
    id: 'claude-code',
    models: [{ id: 'MiniMax-M4[1m]', name: 'MiniMax-M4', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }],
  }],
}

function rowProps(provider = 'deepseek-official'): EngineRowProps {
  return {
    sessionId: brandString<SessionId>('root'),
    locked: false,
    openPane: vi.fn(),
    dismiss: vi.fn(),
    reportFailure: vi.fn(),
    useProjection: (key: string) => key === 'harnessEngines'
      ? { engines }
      : { lastUsed: null, next: { provider, model: provider === 'claude-code' ? 'MiniMax-M4[1m]' : 'deepseek-chat' } },
    t: makeTranslate(zh),
  } as EngineRowProps
}

function paneProps(selectEngine = vi.fn(async () => null as string | null)): EnginePaneProps {
  return {
    ...rowProps('deepseek-official'),
    useCatalog: (select: (value: ModelCatalogSnapshot | null) => unknown) => select(catalog),
    selectEngine,
  } as EnginePaneProps
}

it('opens the engine list from the model menu row', () => {
  const props = rowProps('claude-code')
  render(<EngineRow {...props} />)
  const row = screen.getByRole('menuitem', { name: '选择引擎，当前 Claude Code' })
  expect(row.textContent).toBe('引擎Claude Code')
  expect(row.getAttribute('data-model-menu-pane')).toBe('harness-engine')
  fireEvent.click(row)
  expect(props.openPane).toHaveBeenCalledExactlyOnceWith({ key: 'harness-engine', title: '引擎' })
})

it('hides the row when the host published no engines', () => {
  const props = rowProps()
  props.useProjection = () => undefined
  render(<EngineRow {...props} />)
  expect(screen.queryByRole('menuitem')).toBeNull()
})

it('records the chosen engine model and reports a refusal', async () => {
  const selectEngine = vi.fn(async () => 'session/model-locked: locked')
  const props = paneProps(selectEngine)
  render(<EnginePane {...props} />)
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Claude Code' }))
  await vi.waitFor(() => {
    expect(props.reportFailure).toHaveBeenCalledWith('切换引擎失败：session/model-locked: locked')
  })
  expect(selectEngine).toHaveBeenCalledWith({ provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' })
  expect(props.dismiss).not.toHaveBeenCalled()
})

it('keeps the route and processes in the header and the context reading in the composer', () => {
  const store = createSnapshotStore<ModelCatalogSnapshot | null>(catalog)
  const props = {
    ...rowProps('claude-code'),
    useProjection: (key: string) => key === 'harnessEngines'
      ? { engines }
      : { lastUsed: null, next: { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' } },
    useCatalog: (select: (value: ModelCatalogSnapshot | null) => unknown) => select(store.getSnapshot()),
    useProcesses: (select: (value: object) => unknown) => select({
      engine: { engine: 'Claude Code', busy: true, children: 2, contextWindow: 200_000, contextUsed: 75000 }, jobs: 1,
    }),
    useSession: (select: (value: { subagent: null }) => unknown) => select({ subagent: null }),
    useSessions: (select: (value: { byId: object }) => unknown) => select({ byId: {} }),
    t: makeTranslate(en),
  } as SessionRouteLabelProps
  render(<SessionRouteLabel {...props} />)
  expect(screen.getByText('Claude Code · MiniMax-M4 · High').getAttribute('aria-label')).toBe('Current Claude Code · MiniMax-M4 · High')
  expect(screen.getByLabelText('Background 2')).toBeTruthy()
  expect(screen.getByLabelText('Children 2')).toBeTruthy()
  expect(screen.getByTitle('Claude Code running · Session jobs 1 · Active commands reported by the engine 2')).toBeTruthy()
  expect(screen.queryByRole('meter')).toBeNull()
  expect(screen.queryByText('~75K / 200K')).toBeNull()

  render(<ComposerContext {...props} />)
  expect(screen.getByRole('meter').textContent).toContain('37.5%')
  expect(screen.getByText('~75K / 200K')).toBeTruthy()
  expect(screen.getByLabelText('Background 2')).toBeTruthy()
})
