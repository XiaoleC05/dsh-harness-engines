// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { useSyncExternalStore } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { EnginePane, EngineRow, type EnginePaneProps, type EngineRowProps } from '../src/client/EngineMenu.tsx'
import { SessionRouteLabel, type SessionRouteLabelProps } from '../src/client/SessionRouteLabel.tsx'
import { en, zh } from '../src/client/locales.ts'
import type { HostRouteState, ModelCatalogSnapshot, RouteSelection } from '../src/client/route.ts'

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

interface ProjectionOptions {
  readonly engines?: typeof engines
  readonly next?: RouteSelection | null
  readonly lock?: { readonly selection: RouteSelection } | null
  readonly lockPending?: boolean
  readonly catalog?: ModelCatalogSnapshot | null
  readonly hostLocked?: boolean
  /** Effective `current` of the Host model directory; omitted to exercise the old-host fallback. */
  readonly hostCurrent?: RouteSelection | null
}

function makeProps(options: ProjectionOptions = {}) {
  const recorded = options.next === undefined
    ? { provider: 'deepseek-official', model: 'deepseek-chat' }
    : options.next
  const selectEngine = vi.fn(async (_selection: RouteSelection) => null as string | null)
  const props = {
    sessionId: brandString<SessionId>('root'),
    locked: options.hostLocked === true,
    useCatalog: (select: (value: ModelCatalogSnapshot | null) => unknown) => select(options.catalog === undefined ? catalog : options.catalog),
    ...options.hostCurrent === undefined ? {} : {
      useHostRoute: (select: (value: HostRouteState) => unknown) => select({ current: options.hostCurrent ?? null }),
    },
    useProjection: (key: string) => {
      if (key === 'harnessEngines') return options.engines === undefined ? { engines } : options.engines === null ? undefined : { engines: options.engines }
      if (key === 'modelSelectionLock') return options.lockPending === true ? undefined : options.lock ?? null
      if (key === 'modelSelection') return { lastUsed: null, next: recorded }
      return undefined
    },
    openPane: vi.fn(),
    dismiss: vi.fn(),
    reportFailure: vi.fn(),
    selectEngine,
    t: makeTranslate(zh),
  }
  return { props, selectEngine }
}

function rowProps(options: ProjectionOptions = {}): EngineRowProps {
  return makeProps(options).props as unknown as EngineRowProps
}

function paneProps(options: ProjectionOptions = {}): { props: EnginePaneProps; selectEngine: ReturnType<typeof vi.fn> } {
  const made = makeProps(options)
  return { ...made, props: made.props as unknown as EnginePaneProps }
}

it('opens the engine list from the model menu row and announces the selected state', () => {
  const props = rowProps({ next: { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' } })
  render(<EngineRow {...props} />)
  const row = screen.getByRole('menuitem', { name: '选择引擎，当前 Claude Code，已选择' })
  expect(row.textContent).toBe('引擎Claude Code已选择')
  expect(row.getAttribute('data-model-menu-pane')).toBe('harness-engine')
  expect(row.getAttribute('data-engine-state')).toBe('selected')
  expect(row.hasAttribute('disabled')).toBe(false)
  fireEvent.click(row)
  expect(props.openPane).toHaveBeenCalledExactlyOnceWith({ key: 'harness-engine', title: '引擎' })
})

it('hides the row when the host published no engines', () => {
  const props = rowProps()
  props.useProjection = () => undefined
  props.useCatalog = (select) => select({ groups: [] })
  render(<EngineRow {...props} />)
  expect(screen.queryByRole('menuitem')).toBeNull()
})

it('records the chosen engine model, keeps the pane open, and reports a refusal', async () => {
  const { props, selectEngine } = paneProps()
  selectEngine.mockResolvedValueOnce('session/model-locked: locked')
  render(<EnginePane {...props} />)
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Claude Code' }))
  await vi.waitFor(() => {
    expect(props.reportFailure).toHaveBeenCalledWith('切换引擎失败：session/model-locked: locked')
  })
  expect(selectEngine).toHaveBeenCalledWith({ provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' })
  expect(props.dismiss).not.toHaveBeenCalled()
  cleanup()
  const success = paneProps()
  render(<EnginePane {...success.props} />)
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Claude Code' }))
  await vi.waitFor(() => expect(success.selectEngine).toHaveBeenCalledOnce())
  expect(success.props.dismiss).not.toHaveBeenCalled()
  expect(success.props.reportFailure).not.toHaveBeenCalled()
})

it('shows the displayed engine, model, and effort and explains the automatic lock', () => {
  const { props } = paneProps({ next: { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' } })
  render(<EnginePane {...props} />)
  const pane = document.querySelector('[data-engine-state]') as HTMLElement
  expect(pane.getAttribute('data-engine-state')).toBe('selected')
  expect(pane.querySelector('[data-engine-detail="engine"]')?.textContent).toBe('Claude Code')
  expect(pane.querySelector('[data-engine-detail="model"]')?.textContent).toBe('MiniMax-M4')
  expect(pane.querySelector('[data-engine-detail="effort"]')?.textContent).toBe('High')
  expect(screen.getByRole('status').textContent).toBe('已选择')
  expect(screen.queryByRole('button', { name: '锁定当前选择' })).toBeNull()
  expect(screen.getByText(zh['engine.lockHint'])).toBeTruthy()
})

it('lists every engine as locked and read-only after the Session is locked', async () => {
  const lock = { selection: { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' } }
  const row = rowProps({ lock })
  render(<EngineRow {...row} />)
  const button = screen.getByRole('menuitem', { name: '选择引擎，当前 Claude Code，已锁定' })
  expect(button.textContent).toContain('已锁定')
  expect(button.querySelectorAll('svg')).toHaveLength(1)
  expect(button.hasAttribute('disabled')).toBe(false)
  expect(button.hasAttribute('title')).toBe(false)
  fireEvent.pointerEnter(button.parentElement!)
  await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe(zh['panel.locked']))
  fireEvent.pointerLeave(button.parentElement!)
  fireEvent.click(button)
  expect(row.openPane).toHaveBeenCalledOnce()
  cleanup()
  const { props, selectEngine } = paneProps({ lock })
  render(<EnginePane {...props} />)
  const pane = document.querySelector('[data-engine-state]') as HTMLElement
  expect(pane.getAttribute('data-engine-state')).toBe('locked')
  const options = screen.getAllByRole('menuitemradio') as HTMLButtonElement[]
  expect(options).toHaveLength(2)
  for (const option of options) {
    expect(option.disabled).toBe(true)
    expect(option.textContent).toContain('已锁定')
    expect(option.querySelectorAll('svg')).toHaveLength(1)
  }
  expect(screen.getByRole('menuitemradio', { name: 'Claude Code已锁定' }).getAttribute('aria-checked')).toBe('true')
  expect(screen.queryByText('当前选择')).toBeNull()
  expect(screen.queryByText('新建会话')).toBeNull()
  expect(screen.queryByRole('button', { name: '锁定当前选择' })).toBeNull()
  expect(selectEngine).not.toHaveBeenCalled()
})

it('fail-closes engine controls and shows a waiting state while the lock projection is unknown', () => {
  const next = { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' } as const
  const row = rowProps({ lockPending: true, next })
  render(<EngineRow {...row} />)
  const rowButton = screen.getByRole('menuitem') as HTMLButtonElement
  expect(rowButton.disabled).toBe(true)
  expect(rowButton.getAttribute('data-engine-state')).toBe('pending')
  expect(rowButton.textContent).toContain(zh['engine.lockPending'])
  expect(rowButton.getAttribute('aria-label')).toBe('选择引擎，当前 Claude Code，正在读取锁定状态')
  fireEvent.click(rowButton)
  expect(row.openPane).not.toHaveBeenCalled()
  cleanup()

  const { props, selectEngine } = paneProps({ lockPending: true, next })
  render(<EnginePane {...props} />)
  const pane = document.querySelector('[data-engine-state]') as HTMLElement
  expect(pane.getAttribute('data-engine-state')).toBe('pending')
  expect(screen.getByRole('status').textContent).toBe(zh['engine.lockPending'])
  const options = screen.getAllByRole('menuitemradio') as HTMLButtonElement[]
  expect(options).toHaveLength(2)
  for (const option of options) expect(option.disabled).toBe(true)
  expect(screen.queryByRole('button', { name: zh['engine.lock'] })).toBeNull()
  fireEvent.click(options[0]!)
  expect(selectEngine).not.toHaveBeenCalled()
})

it('shows an empty selection without an explicit lock action', () => {
  const empty = paneProps({ next: null, catalog: { groups: [] } })
  render(<EngineRow {...rowProps({ next: null, catalog: { groups: [] } })} />)
  expect(screen.getByRole('menuitem', { name: '选择引擎，当前 DeepSeek Harness，未选择' }).textContent).toContain('未选择')
  cleanup()
  render(<EnginePane {...empty.props} />)
  expect(screen.getByRole('status').textContent).toBe('未选择')
  expect(screen.queryByRole('button', { name: '锁定当前选择' })).toBeNull()
  expect(screen.getByText(zh['engine.lockNeedSelection'])).toBeTruthy()
})

it('respects the host owner lock on the row and engine options', () => {
  const locked = paneProps({ hostLocked: true })
  render(<EngineRow {...rowProps({ hostLocked: true })} />)
  expect((screen.getByRole('menuitem') as HTMLButtonElement).disabled).toBe(true)
  cleanup()
  render(<EnginePane {...locked.props} />)
  for (const option of screen.getAllByRole('menuitemradio')) expect((option as HTMLButtonElement).disabled).toBe(true)
})

it('only renders a route in the header, leaving context and activities to DSH', () => {
  const store = createSnapshotStore<ModelCatalogSnapshot | null>(catalog)
  const props = {
    ...rowProps({ next: { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' } }),
    useCatalog: (select: (value: ModelCatalogSnapshot | null) => unknown) => select(store.getSnapshot()),
    useSession: (select: (value: { subagent: null }) => unknown) => select({ subagent: null }),
    useSessions: (select: (value: { byId: object }) => unknown) => select({ byId: {} }),
    t: makeTranslate(en),
  } as SessionRouteLabelProps
  render(<SessionRouteLabel {...props} />)
  const label = screen.getByLabelText('Current Claude Code，MiniMax-M4，High')
  expect(label.getAttribute('aria-label')).toBe('Current Claude Code，MiniMax-M4，High')
  expect(label.textContent).toBe('Claude CodeMiniMax-M4High')
  expect([...label.children].map(part => part.textContent)).toEqual(['Claude Code', 'MiniMax-M4', 'High'])
  expect(label.textContent).not.toContain('·')
  expect(label.querySelector('[data-route-detail="engine"]')?.textContent).toBe('Claude Code')
  expect(screen.queryByLabelText('Background 2')).toBeNull()
  expect(screen.queryByRole('meter')).toBeNull()
})

it('keeps the locked host model trigger hoverable, shows the lock notice on activation, then restores it', async () => {
  const host = document.createElement('button')
  host.setAttribute('aria-haspopup', 'menu')
  host.innerHTML = '<span data-provider-id="claude-code" data-model-id="MiniMax-M4[1m]">model</span>'
  document.body.append(host)
  // Land the stale alpha.23 lock styles so the hot-reload cleanup is exercised too.
  host.style.pointerEvents = 'none'
  host.tabIndex = -1
  host.setAttribute('data-harness-model-locked', '')
  let opens = 0
  host.addEventListener('click', () => { opens += 1 })
  const common = {
    ...rowProps({ lock: { selection: { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' } } }),
    useCatalog: (select: (value: ModelCatalogSnapshot | null) => unknown) => select(catalog),
    useSession: (select: (value: { subagent: null }) => unknown) => select({ subagent: null }),
    useSessions: (select: (value: { byId: object }) => unknown) => select({ byId: {} }),
    t: makeTranslate(en),
  } as SessionRouteLabelProps
  const view = render(<SessionRouteLabel {...common} />)
  await waitFor(() => expect(host.getAttribute('aria-disabled')).toBe('true'))
  expect(host.disabled).toBe(false)
  expect(host.matches(':disabled')).toBe(false)
  expect(host.style.pointerEvents).toBe('', 'hover is no longer blocked by pointer-events')
  expect(host.tabIndex).toBe(0)
  expect(host.hasAttribute('data-harness-model-locked')).toBe(true)
  fireEvent.click(host)
  expect(opens).toBe(0, 'the native model menu must not open')
  expect(screen.getByRole('alert').textContent).toContain('This session is locked to one engine and model. Start a new session to switch.')
  let keys = 0
  host.addEventListener('keydown', () => { keys += 1 })
  fireEvent.keyDown(host, { key: 'Enter' })
  expect(keys).toBe(0)
  // A host render that resets the DOM attributes must not reopen the model seat.
  host.removeAttribute('aria-disabled')
  await waitFor(() => expect(host.getAttribute('aria-disabled')).toBe('true'))
  expect(host.style.pointerEvents).toBe('')
  expect(host.tabIndex).toBe(0)
  view.rerender(<SessionRouteLabel {...common} useProjection={(key: string) => key === 'modelSelectionLock' ? null : rowProps().useProjection(key)} />)
  await waitFor(() => expect(host.hasAttribute('aria-disabled')).toBe(false))
  expect(host.tabIndex).toBe(0)
  expect(host.hasAttribute('data-harness-model-locked')).toBe(false)
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  view.unmount()
  host.remove()
})

it('uses the live engine roster when the cached catalog engine list lags behind', () => {
  const stale = { ...catalog, engines: [engines[0]] }
  const options = { next: { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' }, catalog: stale } as const
  const { props } = paneProps(options)
  render(<EngineRow {...props} />)
  expect(screen.getByRole('menuitem', { name: '选择引擎，当前 Claude Code，已选择' })).toBeTruthy()
  cleanup()
  render(<EnginePane {...props} />)
  expect(screen.getByRole('menuitemradio', { name: 'Claude Code' })).toBeTruthy()
  expect(screen.getByRole('menuitemradio', { name: 'DeepSeek Harness' })).toBeTruthy()
})

it('uses a refreshed custom engine roster without reopening the session', () => {
  const props = rowProps({ next: { provider: 'acp-demo', model: 'm' } })
  const updated = { ...catalog, engines: [...engines, { id: 'acp-demo', provider: 'acp-demo', model: 'm', name: 'Demo' }] }
  render(<EngineRow {...props} useCatalog={select => select(updated)} />)
  expect(screen.getByRole('menuitem', { name: '选择引擎，当前 Demo，已选择' })).toBeTruthy()
})

it('shows the inherited catalog default engine before the first model selection', () => {
  const catalogDefault = { ...catalog, default: { provider: 'claude-code', model: 'MiniMax-M4[1m]' } }
  const options = { next: null, catalog: catalogDefault } as const
  const row = rowProps(options)
  render(<EngineRow {...row} />)
  expect(screen.getByRole('menuitem', { name: '选择引擎，当前 Claude Code，已选择' }).textContent).toContain('Claude Code')
  cleanup()
  const { props } = paneProps(options)
  render(<EnginePane {...props} />)
  expect(screen.getByRole('menuitemradio', { name: 'Claude Code' }).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByRole('menuitemradio', { name: 'DeepSeek Harness' }).getAttribute('aria-checked')).toBe('false')
  expect(screen.getByRole('status').textContent).toBe('已选择')
})

it('follows the Host directory current selection when the cached catalog default is stale', () => {
  const staleCatalog = { ...catalog, default: { provider: 'claude-code', model: 'MiniMax-M4[1m]' } }
  const options = {
    next: null,
    catalog: staleCatalog,
    hostCurrent: { provider: 'deepseek-official', model: 'deepseek-chat' },
  } as const
  render(<EngineRow {...rowProps(options)} />)
  expect(screen.getByRole('menuitem', { name: '选择引擎，当前 DeepSeek Harness，已选择' }).textContent).toContain('DeepSeek Harness')
  cleanup()
  render(<EnginePane {...paneProps(options).props} />)
  expect(screen.getByRole('menuitemradio', { name: 'DeepSeek Harness' }).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByRole('menuitemradio', { name: 'Claude Code' }).getAttribute('aria-checked')).toBe('false')
  expect(document.querySelector('[data-engine-detail="engine"]')?.textContent).toBe('DeepSeek Harness')
  cleanup()
  render(<EngineRow {...rowProps({ next: null, catalog: staleCatalog, hostCurrent: null })} />)
  expect(screen.getByRole('menuitem', { name: '选择引擎，当前 DeepSeek Harness，未选择' })).toBeTruthy()
})

it('keeps the header on the Host directory current when the cached catalog default is stale', () => {
  const staleCatalog = { ...catalog, default: { provider: 'claude-code', model: 'MiniMax-M4[1m]' } }
  const props = {
    ...rowProps({ next: null, catalog: staleCatalog, hostCurrent: { provider: 'deepseek-official', model: 'deepseek-chat' } }),
    useSession: (select: (value: { subagent: null }) => unknown) => select({ subagent: null }),
    useSessions: (select: (value: { byId: object }) => unknown) => select({ byId: {} }),
    t: makeTranslate(en),
  } as SessionRouteLabelProps
  render(<SessionRouteLabel {...props} />)
  expect(document.querySelector('[data-route-detail="engine"]')?.textContent).toBe('DeepSeek Harness')
  expect(document.querySelector('[data-route-detail="model"]')?.textContent).toBe('deepseek-chat')
})

it('falls back to the recorded or locked selection when the injected Host route has no current value', () => {
  const next = { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' } as const
  const noHostCurrent = (select: (value: HostRouteState) => unknown) => select({ current: undefined })
  render(<EngineRow {...rowProps({ next })} useHostRoute={noHostCurrent} />)
  expect(screen.getByRole('menuitem', { name: '选择引擎，当前 Claude Code，已选择' }).textContent).toContain('Claude Code')
  cleanup()
  render(<EngineRow {...rowProps({ next: null, lock: { selection: next } })} useHostRoute={noHostCurrent} />)
  expect(screen.getByRole('menuitem', { name: '选择引擎，当前 Claude Code，已锁定' }).textContent).toContain('Claude Code')
})

it('rerenders the engine row when the Host directory current changes', () => {
  const store = createSnapshotStore<HostRouteState>({ current: { provider: 'claude-code', model: 'MiniMax-M4[1m]' } })
  const useHostRoute = <S,>(select: (value: HostRouteState) => S): S => {
    const value = useSyncExternalStore(store.subscribe, store.getSnapshot)
    return select(value)
  }
  render(<EngineRow {...rowProps({ next: null })} useHostRoute={useHostRoute} />)
  expect(screen.getByRole('menuitem', { name: '选择引擎，当前 Claude Code，已选择' })).toBeTruthy()
  act(() => { store.set({ current: { provider: 'deepseek-official', model: 'deepseek-chat' } }) })
  expect(screen.getByRole('menuitem', { name: '选择引擎，当前 DeepSeek Harness，已选择' })).toBeTruthy()
})
