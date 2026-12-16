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

it('shows the teamwork state outside the model menu and toggles it directly', async () => {
  const setTeamMode = vi.fn(async () => null as string | null)
  const p = props({ enabled: false, setTeamMode })
  render(<CollaborationToggle {...p} />)
  const toggle = screen.getByRole('switch', { name: '协作模式：关闭' }) as HTMLButtonElement
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(toggle)
  await waitFor(() => expect(setTeamMode).toHaveBeenCalledExactlyOnceWith('root', true))
  await waitFor(() => expect(toggle.disabled).toBe(false))
  cleanup()
  const on = props({ enabled: true, setTeamMode })
  render(<CollaborationToggle {...on} />)
  fireEvent.click(screen.getByRole('switch', { name: '协作模式：开启' }))
  await waitFor(() => expect(setTeamMode).toHaveBeenLastCalledWith('root', false))
})

it('disables the switch when the Session is locked', () => {
  const p = props({ locked: true, enabled: true })
  render(<CollaborationToggle {...p} />)
  const toggle = screen.getByRole('switch', { name: '协作模式：开启，已锁定' }) as HTMLButtonElement
  expect(toggle.disabled).toBe(true)
  expect(toggle.title).toBe(zh['team.locked'])
  expect(toggle.textContent).toContain('开启 · 已锁定')
  fireEvent.click(toggle)
  expect(p.setTeamMode).not.toHaveBeenCalled()
})

it('hides the switch for subagent Sessions and when the Team projection is absent', () => {
  for (const variant of [{ subagent: true }, { listed: true }, { hidden: true }]) {
    const p = props(variant)
    render(<CollaborationToggle {...p} />)
    expect(screen.queryByRole('switch')).toBeNull()
    cleanup()
  }
})

it('keeps the last state and reports a short failure when saving fails', async () => {
  const p = props({ enabled: false, setTeamMode: vi.fn(async () => 'team/locked: leave this Session') })
  render(<CollaborationToggle {...p} />)
  fireEvent.click(screen.getByRole('switch', { name: '协作模式：关闭' }))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toBe('无法保存协作模式：team/locked: leave this Session')
  expect(alert.title).toBe('无法保存协作模式：team/locked: leave this Session')
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false')
})
