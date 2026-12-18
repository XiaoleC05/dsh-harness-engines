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

it('renders a native Switch in the 协作模式 row and toggles it', async () => {
  const setTeamMode = vi.fn(async () => null as string | null)
  const view = render(<CollaborationToggle {...props({ enabled: false, setTeamMode })} />)
  const row = view.container.querySelector('[data-team-state]') as HTMLElement
  const toggle = screen.getByRole('switch') as HTMLButtonElement
  expect(screen.queryByRole('menuitem')).toBeNull()
  expect(row.textContent).toBe('协作模式')
  expect(row.getAttribute('data-team-state')).toBe('off')
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  expect(toggle.getAttribute('aria-label')).toBe('协作模式：关闭')
  expect(toggle.disabled).toBe(false)
  expect(toggle.hasAttribute('title')).toBe(false)
  fireEvent.pointerEnter(row)
  await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe(zh['team.turnOn']))
  fireEvent.pointerLeave(row)
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  fireEvent.click(toggle)
  await waitFor(() => expect(setTeamMode).toHaveBeenCalledExactlyOnceWith(true))
  await waitFor(() => expect(toggle.disabled).toBe(false))
  cleanup()
  const onView = render(<CollaborationToggle {...props({ enabled: true, setTeamMode })} />)
  const onRow = onView.container.querySelector('[data-team-state]') as HTMLElement
  const onSwitch = screen.getByRole('switch') as HTMLButtonElement
  expect(onRow.getAttribute('data-team-state')).toBe('on')
  expect(onSwitch.getAttribute('aria-checked')).toBe('true')
  expect(onSwitch.getAttribute('aria-label')).toBe('协作模式：开启')
  fireEvent.click(onSwitch)
  await waitFor(() => expect(setTeamMode).toHaveBeenLastCalledWith(false))
})

it('disables the native Switch when the Session is locked', async () => {
  for (const enabled of [true, false]) {
    const view = props({ locked: true, enabled })
    const { container } = render(<CollaborationToggle {...view} />)
    const row = container.querySelector('[data-team-state]') as HTMLElement
    const toggle = screen.getByRole('switch') as HTMLButtonElement
    expect(row.textContent).toBe('协作模式')
    expect(row.getAttribute('data-team-state')).toBe('locked')
    expect(toggle.disabled).toBe(true)
    expect(toggle.getAttribute('aria-checked')).toBe(String(enabled))
    expect(toggle.hasAttribute('title')).toBe(false)
    fireEvent.pointerEnter(row)
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe(zh['team.locked']))
    fireEvent.pointerLeave(row)
    fireEvent.click(toggle)
    expect(view.setTeamMode).not.toHaveBeenCalled()
    cleanup()
  }
})

it('waits without enabling writes while the teamwork or lock projection is pending', () => {
  const hidden = props({ hidden: true })
  const hiddenView = render(<CollaborationToggle {...hidden} />)
  const loadingRow = hiddenView.container.querySelector('[data-team-state]') as HTMLElement
  const loadingSwitch = screen.getByRole('switch') as HTMLButtonElement
  expect(loadingRow.textContent).toBe('协作模式')
  expect(loadingRow.getAttribute('data-team-state')).toBe('loading')
  expect(loadingRow.getAttribute('aria-busy')).toBe('true')
  expect(loadingSwitch.disabled).toBe(true)
  expect(loadingSwitch.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(loadingSwitch)
  expect(hidden.setTeamMode).not.toHaveBeenCalled()
  cleanup()
  const lockPending = props({ enabled: true, lockPending: true })
  const pendingView = render(<CollaborationToggle {...lockPending} />)
  const pendingRow = pendingView.container.querySelector('[data-team-state]') as HTMLElement
  const pendingSwitch = screen.getByRole('switch') as HTMLButtonElement
  expect(pendingRow.getAttribute('data-team-state')).toBe('loading')
  expect(pendingRow.getAttribute('aria-busy')).toBe('true')
  expect(pendingSwitch.disabled).toBe(true)
  fireEvent.click(pendingSwitch)
  expect(lockPending.setTeamMode).not.toHaveBeenCalled()
})

it('hides the row for subagent Sessions and respects the host owner lock', () => {
  for (const variant of [{ subagent: true }, { listed: true }]) {
    render(<CollaborationToggle {...props(variant)} />)
    expect(screen.queryByRole('switch')).toBeNull()
    cleanup()
  }
  const hostLocked = props({ hostLocked: true })
  render(<CollaborationToggle {...hostLocked} />)
  const toggle = screen.getByRole('switch') as HTMLButtonElement
  expect(toggle.disabled).toBe(true)
  fireEvent.click(toggle)
  expect(hostLocked.setTeamMode).not.toHaveBeenCalled()
})

it('keeps the visible state and reports the failure when saving fails', async () => {
  const view = props({ enabled: false, setTeamMode: vi.fn(async () => 'team/locked: leave this Session') })
  render(<CollaborationToggle {...view} />)
  fireEvent.click(screen.getByRole('switch'))
  await waitFor(() => expect(view.reportFailure).toHaveBeenCalledWith('无法保存协作模式：team/locked: leave this Session'))
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false')
  expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(false)
})
