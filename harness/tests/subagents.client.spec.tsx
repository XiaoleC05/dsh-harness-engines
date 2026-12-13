// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useEffect, type ReactNode } from 'react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SubagentBar, type SubagentBarProps } from '../src/client/SubagentBar.tsx'
import { zh } from '../src/client/locales.ts'
import type { HarnessSubagent } from '../src/preferences.ts'

afterEach(cleanup)

function Portal({ children, onKeyDown }: { children: ReactNode; onKeyDown: (e: KeyboardEvent) => void }) {
  useEffect(() => {
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onKeyDown])
  return children
}

function props(subagents: HarnessSubagent[], native = false): SubagentBarProps {
  const catalog = [{ id: 'first', mode: 'continuable', name: '检索' }, { id: 'second', mode: 'one-shot', label: '校对' }]
  return {
    sessionId: 'root',
    useProjection: (key: string) => key === 'subagentCatalog' && native ? catalog : undefined,
    useProcesses: (select: (value: object) => unknown) => select({ jobs: 3, engine: { children: 6, subagents } }),
    useSessions: (select: (value: object) => unknown) => select({
      byId: {
        first: { running: false },
        second: { running: false, projectionValues: { subagentTiming: { lastTurnCompleted: true } } },
        unrelated: { title: '另一个会话', running: true },
      },
      projectionsBySession: {
        first: { values: { subagentCatalog: [{ id: 'root' }, { id: 'nested', label: '测试' }] } },
      },
    }),
    useSessionStatus: (select: (value: object) => unknown) => select(new Map([
      ['first', { running: true }], ['nested', { running: true, pendingInteraction: {} }],
    ])),
    useDocumentPortal: () => Portal,
    t: makeTranslate(zh),
  } as unknown as SubagentBarProps
}

it('keeps the zero state visible and never counts jobs or child commands as agents', () => {
  render(<SubagentBar {...props([])} />)
  const button = screen.getByRole('button', { name: '子代理 · 活跃 0 / 共 0' })
  fireEvent.click(button)
  expect(screen.getByRole('dialog').textContent).toContain('当前会话暂无子代理')
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(button)
})

it('merges only reachable descendants with live agents and refreshes the open list', () => {
  const { rerender } = render(<SubagentBar {...props([
    { id: 'review', name: 'review', status: 'starting' },
    { id: 'second', name: '校对', status: 'completed' },
  ], true)} />)
  const button = screen.getByRole('button', { name: '子代理 · 活跃 3 / 共 4' })
  expect(button.textContent).toContain('测试等待中')
  fireEvent.click(button)
  const panel = within(screen.getByRole('dialog', { name: '子代理' }))
  expect(panel.getAllByRole('listitem').map(row => row.textContent)).toEqual(['检索运行中', '测试等待中', 'review启动中', '校对已完成'])
  rerender(<SubagentBar {...props([{ id: 'review', name: 'review', status: 'failed' }], true)} />)
  expect(button.textContent).toContain('2/4')
  expect(panel.getByText('失败')).toBeTruthy()
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(button)
  const other = { ...props([]), sessionId: brandString<SessionId>('other') }
  rerender(<SubagentBar {...other} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('button').textContent).toBe('子代理0')
})
