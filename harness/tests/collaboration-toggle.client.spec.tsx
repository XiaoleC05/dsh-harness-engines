// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { CollaborationToggle, type CollaborationToggleProps } from '../src/client/CollaborationToggle.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

function props(options: { enabled?: boolean; locked?: boolean; subagent?: boolean; listed?: boolean; hidden?: boolean; setTeamMode?: CollaborationToggleProps['setTeamMode'] } = {}): CollaborationToggleProps {
  const select = (options.subagent || options.listed) ? { subagent: options.subagent ? {} : null } : null
  return {
    sessionId: 'root',
    useProjection: (key: string) => key === 'agentTeam'
      ? options.hidden === true ? undefined : { enabled: options.enabled === true, tasks: [] }
      : key === 'modelSelectionLock' && options.locked === true ? { selection: { provider: 'alpha', model: 'a' } } : null,
    useSession: (pick: (value: { subagent: object | null }) => unknown) => pick({ subagent: select?.subagent ?? null }),
    useSessions: (pick: (value: { byId: { root?: { origin?: string } } }) => unknown) => pick({
      byId: options.listed === true ? { root: { origin: 'subagent' } } : {},
    }),
    setTeamMode: options.setTeamMode ?? vi.fn(async () => null),
    t: makeTranslate(zh),
  } as unknown as CollaborationToggleProps
}

it('shows only an icon switch while off and expands the state while enabled', async () => {
  const setTeamMode = vi.fn(async () => null as string | null)
  render(<CollaborationToggle {...props({ enabled: false, setTeamMode })} />)
  const off = screen.getByRole('switch', { name: '协作模式：关闭' }) as HTMLButtonElement
  expect(off.textContent).toBe('')
  expect(off.title).toBe(zh['team.turnOn'])
  expect(screen.queryByText(zh['team.label'])).toBeNull()
  fireEvent.click(off)
  await waitFor(() => expect(setTeamMode).toHaveBeenCalledExactlyOnceWith('root', true))
  await waitFor(() => expect(off.disabled).toBe(false))
  cleanup()
  render(<CollaborationToggle {...props({ enabled: true, setTeamMode })} />)
  const on = screen.getByRole('switch', { name: '协作模式：开启' })
  expect(on.textContent).toContain('协作模式')
  expect(on.textContent).toContain('已开启')
  expect(on.title).toBe(zh['team.turnOff'])
  fireEvent.click(on)
  await waitFor(() => expect(setTeamMode).toHaveBeenLastCalledWith('root', false))
})

it('replaces the switch with a readable locked badge when teamwork is on', () => {
  const p = props({ locked: true, enabled: true })
  render(<CollaborationToggle {...p} />)
  expect(screen.queryByRole('switch')).toBeNull()
  const badge = screen.getByRole('status', { name: '协作模式：开启，已锁定' })
  expect(badge.tagName).toBe('SPAN')
  expect(badge.textContent).toContain('协作模式')
  expect(badge.textContent).toContain('已开启')
  expect(badge.title).toBe(zh['team.locked'])
  expect(badge.querySelectorAll('svg')).toHaveLength(2)
  const description = document.getElementById(badge.getAttribute('aria-describedby') ?? '')
  expect(description?.textContent).toBe(zh['team.locked'])
  expect(p.setTeamMode).not.toHaveBeenCalled()
})

it('hides the control for subagents, hidden Team projections, and locked-off Sessions', () => {
  for (const variant of [{ subagent: true }, { listed: true }, { hidden: true }, { locked: true, enabled: false }]) {
    render(<CollaborationToggle {...props(variant)} />)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    cleanup()
  }
})

it('keeps the last state and reports the full failure text when saving fails', async () => {
  const setTeamMode = vi.fn(async () => 'team/locked: leave this Session')
  render(<CollaborationToggle {...props({ enabled: false, setTeamMode })} />)
  fireEvent.click(screen.getByRole('switch', { name: '协作模式：关闭' }))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toBe('无法保存协作模式：team/locked: leave this Session')
  expect(alert.title).toBe('无法保存协作模式：team/locked: leave this Session')
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false')
})
