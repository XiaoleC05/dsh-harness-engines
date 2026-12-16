// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { EnginePane, EngineRow, type EnginePaneProps, type EngineRowProps } from '../src/client/EngineMenu.tsx'
import { SessionRouteLabel, type SessionRouteLabelProps } from '../src/client/SessionRouteLabel.tsx'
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
    useCatalog: (select: (value: ModelCatalogSnapshot | null) => unknown) => select(catalog),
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

it('only renders a route in the header, leaving context and activities to DSH', () => {
  const store = createSnapshotStore<ModelCatalogSnapshot | null>(catalog)
  const props = {
    ...rowProps('claude-code'),
    useProjection: (key: string) => key === 'harnessEngines'
      ? { engines }
      : { lastUsed: null, next: { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' } },
    useCatalog: (select: (value: ModelCatalogSnapshot | null) => unknown) => select(store.getSnapshot()),
    useSession: (select: (value: { subagent: null }) => unknown) => select({ subagent: null }),
    useSessions: (select: (value: { byId: object }) => unknown) => select({ byId: {} }),
    t: makeTranslate(en),
  } as SessionRouteLabelProps
  render(<SessionRouteLabel {...props} />)
  expect(screen.getByText('Claude Code · MiniMax-M4 · High').getAttribute('aria-label')).toBe('Current Claude Code · MiniMax-M4 · High')
  expect(screen.queryByLabelText('Background 2')).toBeNull()
  expect(screen.queryByRole('meter')).toBeNull()
})

it('respects the session lock even when the host menu allows selection', () => {
  const props = paneProps()
  const project = props.useProjection
  const locked = ((key: string) => key === 'modelSelectionLock'
    ? { selection: { provider: 'claude-code', model: 'MiniMax-M4[1m]' } }
    : project(key as 'harnessEngines')) as EnginePaneProps['useProjection']
  render(<EngineRow {...rowProps()} useProjection={locked} />)
  render(<EnginePane {...props} useProjection={locked} />)
  const row = screen.getByRole('menuitem', { name: '选择引擎，当前 Claude Code，已锁定' })
  expect(row.hasAttribute('disabled')).toBe(true)
  expect(row.title).toBe(zh['panel.locked'])
  expect(row.textContent).toContain('已锁定')
  expect(row.querySelector('svg')).not.toBeNull()
  const target = screen.getByRole('menuitemradio', { name: 'DeepSeek Harness' })
  expect(target.hasAttribute('disabled')).toBe(true)
  fireEvent.click(target)
  expect(props.selectEngine).not.toHaveBeenCalled()
})

it('uses a refreshed custom engine roster without reopening the session', () => {
  const props = rowProps('acp-demo')
  const updated = { ...catalog, engines: [...engines, { id: 'acp-demo', provider: 'acp-demo', model: 'm', name: 'Demo' }] }
  render(<EngineRow {...props} useCatalog={select => select(updated)} />)
  expect(screen.getByRole('menuitem', { name: '选择引擎，当前 Demo' })).toBeTruthy()
})

it('shows the inherited catalog default engine before the first model selection', () => {
  const props = rowProps('deepseek-official')
  const inherited = { ...catalog, default: { provider: 'claude-code', model: 'MiniMax-M4[1m]' } }
  const blank = Object.assign(props, {
    useProjection: (key: string) => key === 'harnessEngines' ? { engines } : { lastUsed: null, next: null },
    useCatalog: (select: (value: ModelCatalogSnapshot | null) => unknown) => select(inherited),
  })
  render(<EngineRow {...blank} />)
  expect(screen.getByRole('menuitem', { name: '选择引擎，当前 Claude Code' }).textContent).toContain('Claude Code')
  cleanup()
  render(<EnginePane {...blank} selectEngine={vi.fn(async () => null)} />)
  expect(screen.getByRole('menuitemradio', { name: 'Claude Code' }).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByRole('menuitemradio', { name: 'DeepSeek Harness' }).getAttribute('aria-checked')).toBe('false')
})
