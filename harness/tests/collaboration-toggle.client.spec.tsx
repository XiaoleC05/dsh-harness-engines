// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { CollaborationToggle, type CollaborationToggleProps } from '../src/client/CollaborationToggle.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

function props(options: { enabled?: boolean; locked?: boolean; lockPending?: boolean; subagent?: boolean; listed?: boolean; hidden?: boolean; hostLocked?: boolean; setTeamMode?: CollaborationToggleProps['setTeamMode'] } = {}): CollaborationToggleProps {
  return {
    sessionId: 'root',
    locked: options.hostLocked === true,
    useProjection: (key: string) => {
      if (key === 'agentTeam') return options.hidden === true ? undefined : { enabled: options.enabled === true, tasks: [] }
      if (key === 'modelSelectionLock') {
        if (options.lockPending === true) return undefined
        return options.locked === true ? { selection: { provider: 'alpha', model: 'a' } } : null
      }
      return undefined
    },
    useSession: (pick: (value: { subagent: object | null }) => unknown) => pick({ subagent: options.subagent === true ? {} : null }),
    useSessions: (pick: (value: { byId: { root?: { origin?: string } } }) => unknown) => pick({
      byId: options.listed === true ? { root: { origin: 'subagent' } } : {},
    }),
    reportFailure: vi.fn(),
    setTeamMode: options.setTeamMode ?? vi.fn(async () => null),
    t: makeTranslate(zh),
  } as unknown as CollaborationToggleProps
}

it('renders a visible 协作模式 option row and toggles when clicked', async () => {
  const setTeamMode = vi.fn(async () => null as string | null)
  render(<CollaborationToggle {...props({ enabled: false, setTeamMode })} />)
  const row = screen.getByRole('menuitem') as HTMLButtonElement
  expect(row.textContent).toBe('协作模式关闭')
  expect(row.getAttribute('data-team-state')).toBe('off')
  expect(row.disabled).toBe(false)
  expect(row.hasAttribute('title')).toBe(false)
  fireEvent.pointerEnter(row.parentElement!)
  await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe(zh['team.turnOn']))
  fireEvent.pointerLeave(row.parentElement!)
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  fireEvent.click(row)
  await waitFor(() => expect(setTeamMode).toHaveBeenCalledExactlyOnceWith(true))
  await waitFor(() => expect(row.disabled).toBe(false))
  cleanup()
  render(<CollaborationToggle {...props({ enabled: true, setTeamMode })} />)
  const on = screen.getByRole('menuitem') as HTMLButtonElement
  expect(on.textContent).toBe('协作模式开启')
  expect(on.getAttribute('data-team-state')).toBe('on')
  fireEvent.click(on)
  await waitFor(() => expect(setTeamMode).toHaveBeenLastCalledWith(false))
})

it('shows 已锁定 and disables the row after the Session is locked', async () => {
  for (const enabled of [true, false]) {
    const view = props({ locked: true, enabled })
    render(<CollaborationToggle {...view} />)
    const row = screen.getByRole('menuitem') as HTMLButtonElement
    expect(row.textContent).toBe('协作模式已锁定')
    expect(row.disabled).toBe(true)
    expect(row.hasAttribute('title')).toBe(false)
    expect(row.getAttribute('data-team-state')).toBe('locked')
    fireEvent.pointerEnter(row.parentElement!)
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe(zh['team.locked']))
    fireEvent.pointerLeave(row.parentElement!)
    fireEvent.click(row)
    expect(view.setTeamMode).not.toHaveBeenCalled()
    cleanup()
  }
})

it('waits without enabling writes while the teamwork or lock projection is pending', () => {
  const hidden = props({ hidden: true })
  render(<CollaborationToggle {...hidden} />)
  const loading = screen.getByRole('menuitem') as HTMLButtonElement
  expect(loading.textContent).toContain('读取中')
  expect(loading.disabled).toBe(true)
  expect(loading.getAttribute('data-team-state')).toBe('loading')
  fireEvent.click(loading)
  expect(hidden.setTeamMode).not.toHaveBeenCalled()
  cleanup()
  const lockPending = props({ enabled: true, lockPending: true })
  render(<CollaborationToggle {...lockPending} />)
  const pending = screen.getByRole('menuitem') as HTMLButtonElement
  expect(pending.disabled).toBe(true)
  fireEvent.click(pending)
  expect(lockPending.setTeamMode).not.toHaveBeenCalled()
})

it('hides the row for subagent Sessions and respects the host owner lock', () => {
  for (const variant of [{ subagent: true }, { listed: true }]) {
    render(<CollaborationToggle {...props(variant)} />)
    expect(screen.queryByRole('menuitem')).toBeNull()
    cleanup()
  }
  const hostLocked = props({ hostLocked: true })
  render(<CollaborationToggle {...hostLocked} />)
  const row = screen.getByRole('menuitem') as HTMLButtonElement
  expect(row.disabled).toBe(true)
  fireEvent.click(row)
  expect(hostLocked.setTeamMode).not.toHaveBeenCalled()
})

it('keeps the visible state and reports the failure when saving fails', async () => {
  const view = props({ enabled: false, setTeamMode: vi.fn(async () => 'team/locked: leave this Session') })
  render(<CollaborationToggle {...view} />)
  fireEvent.click(screen.getByRole('menuitem'))
  await waitFor(() => expect(view.reportFailure).toHaveBeenCalledWith('无法保存协作模式：team/locked: leave this Session'))
  expect(screen.getByRole('menuitem').textContent).toBe('协作模式关闭')
})
