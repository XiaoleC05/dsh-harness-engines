// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { EnginePanelBody, EnginePanelFrame, type EnginePanelBodyProps, type EnginePanelFrameProps } from '../src/client/EnginePanel.tsx'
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
  return {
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

it('lists every engine and marks the recorded one', () => {
  render(<EnginePanelBody {...bodyProps()} />)
  expect(screen.getByRole('heading', { name: '引擎' })).toBeTruthy()
  const rows = screen.getAllByRole('listitem')
  expect(rows.map(row => row.textContent)).toEqual([
    'DeepSeek Harnessdeepseek-official/deepseek-chat',
    'Claude Codeclaude-code/MiniMax-M4[1m]',
  ])
  expect(rows[0]?.getAttribute('aria-current')).toBe('true')
  expect(rows[1]?.getAttribute('aria-current')).toBeNull()
})

it('shows the active route above the roster', () => {
  render(<EnginePanelBody {...bodyProps()} />)
  expect(screen.getByText('DeepSeek Harness · deepseek-chat')).toBeTruthy()
})

it('displays the locked route when the pending choice and engine default differ', () => {
  render(<EnginePanelBody {...bodyProps({ selection: { provider: 'claude-code', model: 'locked-model' } })} />)
  expect(screen.getByText('Claude Code · locked-model')).toBeTruthy()
  expect(screen.getByText('claude-code/locked-model').closest('li')?.getAttribute('aria-current')).toBe('true')
})

it('leaves every row unmarked before the first selection', () => {
  const props = bodyProps()
  props.useProjection = ((key: string) => key === 'harnessEngines' ? { engines } : null) as EnginePanelBodyProps['useProjection']
  render(<EnginePanelBody {...props} />)
  expect(screen.getAllByRole('listitem').every(row => !row.hasAttribute('aria-current'))).toBe(true)
})

it('offers no control of its own', () => {
  render(<EnginePanelBody {...bodyProps()} />)
  expect(screen.queryAllByRole('button')).toHaveLength(0)
  expect(screen.queryAllByRole('radio')).toHaveLength(0)
  expect(screen.getByText('切换引擎请用输入框旁的模型菜单。')).toBeTruthy()
})

it('explains the lock instead of offering a switch', () => {
  render(<EnginePanelBody {...bodyProps({ selection: { provider: 'deepseek-official', model: 'deepseek-chat' } })} />)
  expect(screen.getByText('本会话已锁定引擎与模型，要换引擎请新建会话。')).toBeTruthy()
})

it('asks for a session before showing a roster', () => {
  const props = { ...bodyProps(), sessionId: undefined }
  render(<EnginePanelBody {...props} />)
  expect(screen.getByText('打开一个会话后，这里会显示它使用的引擎。')).toBeTruthy()
  expect(screen.queryAllByRole('listitem')).toHaveLength(0)
})
