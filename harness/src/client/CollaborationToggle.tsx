/** Ambient composer-dock Agent teamwork control. */
import { useRef, useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { NS } from './locales.ts'
import css from './CollaborationToggle.module.css'

export interface CollaborationToggleInjected {
  /** Save one root Session's Agent teamwork mode. */
  setTeamMode(sessionId: SessionId, enabled: boolean): Promise<string | null>
}

export type CollaborationToggleProps = PropsRuntime<'conversation.composer.dock'>
  & PropsLocale<typeof NS> & InjectFace<CollaborationToggleInjected>

function TeamIcon(): ReactNode {
  return (
    <svg className={css.icon} viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="6" cy="5" r="2.1" />
      <path d="M2.5 13v-1.1a3.5 3.5 0 0 1 7 0V13" />
      <circle cx="11" cy="5.4" r="1.6" />
      <path d="M10 8.7a2.7 2.7 0 0 1 3.5 2.6V13" />
    </svg>
  )
}

/** Switch Agent teamwork directly in the composer dock; locked Sessions stay read-only. */
export function CollaborationToggle({
  sessionId, useProjection, useSession, useSessions, setTeamMode, t,
}: CollaborationToggleProps): ReactNode {
  const readProjection = useProjection as unknown as (key: string) => unknown
  const team = readProjection('agentTeam') as { readonly enabled: boolean } | undefined
  const lock = readProjection('modelSelectionLock') as { readonly selection?: unknown } | null | undefined
  const addressed = useSession(snapshot => snapshot.subagent !== null)
  const listed = useSessions(state => state.byId[sessionId]?.origin === 'subagent')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string>()
  // 缺协作投影时保留上一次有效状态；锁投影未知时只能等待，不能当作未锁定。
  const lastValid = useRef<{ readonly enabled: boolean; readonly locked: boolean } | undefined>(undefined)
  if (team !== undefined && lock !== undefined) lastValid.current = { enabled: team.enabled === true, locked: lock?.selection != null }
  const stale = team === undefined && lock !== undefined && lastValid.current !== undefined
  const current = lock === undefined
    ? undefined
    : team === undefined ? lastValid.current : { enabled: team.enabled === true, locked: lock?.selection != null }
  if (addressed || listed) return null
  if (current === undefined) {
    return (
      <span className={css.root} data-team-state="loading">
        <span className={css.placeholder} role="status" aria-label={t('team.loading')}>
          <span className={css.skeleton} aria-hidden="true" />
        </span>
      </span>
    )
  }
  const { enabled, locked } = current
  const toggle = (): void => {
    if (pending || stale || locked) return
    setPending(true)
    setFailure(undefined)
    void setTeamMode(sessionId, !enabled).then((error) => {
      if (error !== null) setFailure(error)
    }, (reason: unknown) => {
      setFailure(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => { setPending(false) })
  }
  return (
    <span className={css.root} data-team-state={locked ? 'locked' : enabled ? 'on' : 'off'}>
      <button type="button" role="switch"
        className={css.toggle + (enabled ? ' ' + css.on : '')}
        aria-checked={enabled} aria-busy={pending || stale || undefined}
        aria-label={t('team.toggle', { state: enabled ? t('team.on') : t('team.off') })}
        disabled={pending || stale || locked}
        title={locked ? t('team.locked') : stale ? t('team.loading') : enabled ? t('team.turnOff') : t('team.turnOn')}
        onClick={toggle}>
        <TeamIcon />
      </button>
      {failure !== undefined && <span className={css.error} role="alert" title={t('team.failed', { message: failure })}>
        {t('team.failed', { message: failure })}
      </span>}
    </span>
  )
}
