// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { CollaborationToggle, type CollaborationToggleProps } from '../src/client/CollaborationToggle.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

function props(options: { enabled?: boolean; locked?: boolean; lockPending?: boolean; subagent?: boolean; listed?: boolean; hidden?: boolean; setTeamMode?: CollaborationToggleProps['setTeamMode'] } = {}): CollaborationToggleProps {
  const select = (options.subagent || options.listed) ? { subagent: options.subagent ? {} : null } : null
  return {
    sessionId: 'root',
    useProjection: (key: string) => {
      if (key === 'agentTeam') return options.hidden === true ? undefined : { enabled: options.enabled === true, tasks: [] }
      if (key === 'modelSelectionLock') {
        if (options.lockPending === true) return undefined
        return options.locked === true ? { selection: { provider: 'alpha', model: 'a' } } : null
      }
      return undefined
    },
    useSession: (pick: (value: { subagent: object | null }) => unknown) => pick({ subagent: select?.subagent ?? null }),
    useSessions: (pick: (value: { byId: { root?: { origin?: string } } }) => unknown) => pick({
      byId: options.listed === true ? { root: { origin: 'subagent' } } : {},
    }),
    setTeamMode: options.setTeamMode ?? vi.fn(async () => null),
    t: makeTranslate(zh),
  } as unknown as CollaborationToggleProps
}

it('renders one icon-only direct switch with no visible label in either state', async () => {
  const setTeamMode = vi.fn(async () => null as string | null)
  render(<CollaborationToggle {...props({ enabled: false, setTeamMode })} />)
  const off = screen.getByRole('switch', { name: '协作模式：关闭' }) as HTMLButtonElement
  expect(off.textContent).toBe('')
  expect(off.title).toBe(zh['team.turnOn'])
  expect(off.closest('[data-team-state]')?.getAttribute('data-team-state')).toBe('off')
  expect(off.closest('[data-team-state]')?.textContent).toBe('')
  fireEvent.click(off)
  await waitFor(() => expect(setTeamMode).toHaveBeenCalledExactlyOnceWith('root', true))
  await waitFor(() => expect(off.disabled).toBe(false))
  cleanup()
  render(<CollaborationToggle {...props({ enabled: true, setTeamMode })} />)
  const on = screen.getByRole('switch', { name: '协作模式：开启' })
  expect(on.textContent).toBe('')
  expect(on.className).toContain('on')
  expect(on.title).toBe(zh['team.turnOff'])
  expect(screen.queryByText('协作模式')).toBeNull()
  fireEvent.click(on)
  await waitFor(() => expect(setTeamMode).toHaveBeenLastCalledWith('root', false))
})

it('disables the same icon switch without adding visible lock text after the Session is locked', () => {
  for (const enabled of [true, false]) {
    const view = props({ locked: true, enabled })
    render(<CollaborationToggle {...view} />)
    const button = screen.getByRole('switch', { name: enabled ? '协作模式：开启' : '协作模式：关闭' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.textContent).toBe('')
    expect(button.title).toBe(zh['team.locked'])
    expect(button.getAttribute('aria-checked')).toBe(String(enabled))
    expect(button.closest('[data-team-state]')?.getAttribute('data-team-state')).toBe('locked')
    expect(screen.queryByText('已锁定')).toBeNull()
    fireEvent.click(button)
    expect(view.setTeamMode).not.toHaveBeenCalled()
    cleanup()
  }
})

it('renders a stable placeholder while the teamwork projection is unavailable', () => {
  render(<CollaborationToggle {...props({ hidden: true })} />)
  const placeholder = screen.getByRole('status', { name: '正在读取协作状态' })
  expect(placeholder.textContent).toBe('')
  expect(placeholder.closest('[data-team-state]')?.getAttribute('data-team-state')).toBe('loading')
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
})

it('waits without writing an unknown lock into the last valid state', () => {
  const setTeamMode = vi.fn(async () => null as string | null)
  const view = render(<CollaborationToggle {...props({ enabled: true, lockPending: true, setTeamMode })} />)
  expect(screen.getByRole('status', { name: '正在读取协作状态' })).toBeTruthy()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(document.querySelector('[data-team-state]')?.getAttribute('data-team-state')).toBe('loading')
  view.rerender(<CollaborationToggle {...props({ hidden: true, lockPending: true, setTeamMode })} />)
  expect(screen.getByRole('status', { name: '正在读取协作状态' })).toBeTruthy()
  expect(screen.queryByRole('switch')).toBeNull()
  view.rerender(<CollaborationToggle {...props({ enabled: false, setTeamMode })} />)
  const off = screen.getByRole('switch', { name: '协作模式：关闭' }) as HTMLButtonElement
  expect(off.disabled).toBe(false)
  expect(setTeamMode).not.toHaveBeenCalled()
})

it('keeps the last valid teamwork state when the projection temporarily disappears', async () => {
  const setTeamMode = vi.fn(async () => null as string | null)
  const view = render(<CollaborationToggle {...props({ enabled: true, setTeamMode })} />)
  const on = screen.getByRole('switch', { name: '协作模式：开启' }) as HTMLButtonElement
  expect(on.disabled).toBe(false)
  view.rerender(<CollaborationToggle {...props({ hidden: true, setTeamMode })} />)
  const stale = screen.getByRole('switch', { name: '协作模式：开启' }) as HTMLButtonElement
  expect(stale.disabled).toBe(true)
  expect(stale.title).toBe(zh['team.loading'])
  expect(stale.getAttribute('aria-busy')).toBe('true')
  expect(stale.textContent).toBe('')
  fireEvent.click(stale)
  expect(setTeamMode).not.toHaveBeenCalled()
  view.rerender(<CollaborationToggle {...props({ enabled: false, setTeamMode })} />)
  expect(screen.getByRole('switch', { name: '协作模式：关闭' }).hasAttribute('disabled')).toBe(false)
})

it('hides the control for subagent Sessions', () => {
  for (const variant of [{ subagent: true }, { listed: true }]) {
    render(<CollaborationToggle {...props(variant)} />)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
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
  // 再次点击会重试保存。
  fireEvent.click(screen.getByRole('switch', { name: '协作模式：关闭' }))
  await waitFor(() => expect(setTeamMode).toHaveBeenCalledTimes(2))
})
