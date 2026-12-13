// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { EnginePanelBody, EnginePanelFrame, type EnginePanelBodyProps, type EnginePanelFrameProps } from '../src/client/EnginePanel.tsx'
import type { EngineDocument, EnginePreferences } from '../src/preferences.ts'
import { zh } from '../src/client/locales.ts'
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

/**
 * Build body props with one recorded selection and one lock value.
 * @param lock - the Session's `modelSelectionLock` projection.
 * @returns props the body renders with.
 */
function bodyProps(lock: unknown = null): EnginePanelBodyProps {
  const doc: EngineDocument = {
    engines: engines.map(row => ({
      ...row, preferences: { id: row.id, models: [] },
      models: row.id === 'claude-code'
        ? [{ provider: row.provider, id: row.model, name: 'MiniMax-M4', contextWindow: 1_000_000, defaultEffort: 'high', efforts: ['low', 'high'] }]
        : [],
    })),
    revision: 4, canOpenSwitch: true,
    providers: [{ engine: 'claude-code', name: 'Local vendor', current: true }],
  }
  return {
    actions: {
      load: vi.fn(async () => doc),
      openSwitch: vi.fn(async () => {}),
      save: vi.fn(async (preferences: EnginePreferences) => ({
        ...doc, revision: 5, engines: doc.engines.map(e => e.id === preferences.id ? { ...e, preferences } : e),
      })),
    },
    selectModel: vi.fn(async () => null),
    sessionId: brandString<SessionId>('root'),
    useProjection: (key: string) => key === 'harnessEngines'
      ? { engines }
      : key === 'modelSelectionLock'
        ? lock
        : { lastUsed: null, next: { provider: 'deepseek-official', model: 'deepseek-chat' } },
    useCatalog: (select: (value: ModelCatalogSnapshot | null) => unknown) => select(catalog),
    t: makeTranslate(zh),
  } as unknown as EnginePanelBodyProps
}

it('renders the panel body inside the main column', () => {
  const props = { renderSlot: () => <p>body</p> } as unknown as EnginePanelFrameProps
  render(<EnginePanelFrame {...props} />)
  expect(screen.getByText('body')).toBeTruthy()
})

it('lists every engine and marks the recorded one', async () => {
  render(<EnginePanelBody {...bodyProps()} />)
  await screen.findByLabelText(zh['settings.default'])
  expect(screen.getByRole('heading', { name: '引擎' })).toBeTruthy()
  const rows = screen.getAllByRole('listitem')
  expect(rows.map(row => row.textContent)).toEqual([
    'DeepSeek Harnessdeepseek-official/deepseek-chat',
    'Claude Codeclaude-code/MiniMax-M4[1m]',
  ])
  expect(rows[0]?.getAttribute('aria-current')).toBe('true')
  expect(rows[1]?.getAttribute('aria-current')).toBeNull()
})

it('shows the active route above the roster', async () => {
  render(<EnginePanelBody {...bodyProps()} />)
  await screen.findByLabelText(zh['settings.default'])
  expect(screen.getByText('DeepSeek Harness · deepseek-chat')).toBeTruthy()
})

it('displays the locked route when the pending choice and engine default differ', async () => {
  render(<EnginePanelBody {...bodyProps({ selection: { provider: 'claude-code', model: 'locked-model' } })} />)
  await screen.findByLabelText(zh['settings.default'])
  expect(screen.getByText('Claude Code · locked-model')).toBeTruthy()
  expect(screen.getByText('claude-code/locked-model').closest('li')?.getAttribute('aria-current')).toBe('true')
})

it('leaves every row unmarked before the first selection', async () => {
  const props = bodyProps()
  props.useProjection = ((key: string) => key === 'harnessEngines' ? { engines } : null) as EnginePanelBodyProps['useProjection']
  render(<EnginePanelBody {...props} />)
  await screen.findByLabelText(zh['settings.default'])
  expect(screen.getAllByRole('listitem').every(row => !row.hasAttribute('aria-current'))).toBe(true)
})


it('shows CC Switch and selects a model for the open session without changing a profile', async () => {
  const props = bodyProps()
  render(<EnginePanelBody {...props} />)
  await screen.findByLabelText(zh['settings.default'])
  fireEvent.click(screen.getByText('Claude Code'))
  expect(screen.getByText('1M')).toBeTruthy()
  expect(screen.getByText('Local vendor')).toBeTruthy()
  fireEvent.click(screen.getByText(zh['settings.open']))
  await waitFor(() => expect(screen.getByText(zh['settings.use']).hasAttribute('disabled')).toBe(false))
  expect(props.actions.openSwitch).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByText(zh['settings.use']))
  await screen.findByText(zh['settings.savedSelection'])
  expect(props.selectModel).toHaveBeenCalledWith({ provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' })
  expect(props.actions.save).not.toHaveBeenCalled()
})

it('edits future defaults while keeping a bound session locked', async () => {
  const props = bodyProps({ selection: { provider: 'claude-code', model: 'locked-model' } })
  render(<EnginePanelBody {...props} />)
  const select = await screen.findByLabelText(zh['settings.default']) as HTMLSelectElement
  expect(screen.queryByText(zh['settings.use'])).toBeNull()
  fireEvent.change(select, { target: { value: select.options[1]!.value } })
  fireEvent.change(screen.getByLabelText(zh['settings.idle']), { target: { value: '5' } })
  fireEvent.click(screen.getByText(zh['settings.save']))
  await screen.findByText(zh['settings.saved'])
  expect(props.actions.save).toHaveBeenCalledWith({
    id: 'claude-code', models: [], idleTimeoutMs: 300000, preferred: { provider: 'claude-code', model: 'MiniMax-M4[1m]' },
  }, 4)
  expect(props.selectModel).not.toHaveBeenCalled()
})

it('adds a custom model without a session and refuses duplicates and invalid efforts', async () => {
  const props = bodyProps()
  render(<EnginePanelBody {...props} sessionId={undefined} />)
  await screen.findByLabelText(zh['settings.default'])
  fireEvent.click(screen.getByText('Claude Code'))
  fireEvent.click(screen.getByText(/添加模型/u))
  const set = (field: keyof typeof zh, value: string) => fireEvent.change(screen.getByLabelText(zh[field]), { target: { value } })
  set('settings.modelId', 'MiniMax-M4[1m]')
  fireEvent.click(screen.getByText(zh['settings.save']))
  expect(screen.getByRole('alert').textContent).toBe(zh['settings.duplicate'])
  set('settings.modelId', 'custom')
  set('settings.window', '16384')
  set('settings.effort', 'low')
  fireEvent.click(screen.getByText(zh['settings.save']))
  expect(screen.getByRole('alert').textContent).toBe(zh['settings.invalid'])
  expect(props.actions.save).not.toHaveBeenCalled()
  set('settings.efforts', 'low, high')
  fireEvent.click(screen.getByText(zh['settings.save']))
  await screen.findByText('claude-code/custom')
  expect(props.actions.save).toHaveBeenCalledWith({
    id: 'claude-code', models: [{
      provider: 'claude-code', id: 'custom', name: 'custom', contextWindow: 16384,
      efforts: ['low', 'high'], defaultEffort: 'low', inputModalities: ['text'],
    }],
  }, 4)
})

it('preserves the draft and reports conflicts when the profile changed', async () => {
  const props = bodyProps()
  vi.mocked(props.actions.save).mockRejectedValue(new Error('conflict'))
  render(<EnginePanelBody {...props} />)
  await screen.findByLabelText(zh['settings.default'])
  fireEvent.click(screen.getByText('Claude Code'))
  fireEvent.click(screen.getByText(zh['settings.edit']))
  fireEvent.change(screen.getByLabelText(zh['settings.name']), { target: { value: 'Edited' } })
  fireEvent.click(screen.getByText(zh['settings.save']))
  expect((await screen.findByRole('alert')).textContent).toBe(zh['settings.conflict'])
  expect(screen.getByDisplayValue('Edited')).toBeTruthy()
  fireEvent.click(screen.getByText(zh['settings.cancel']))
  expect(screen.getByText(zh['settings.refresh']).hasAttribute('disabled')).toBe(false)
})
