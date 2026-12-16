/** Ambient composer-dock Agent teamwork control. */
import { useId, useState, type ReactNode } from 'react'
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

function LockIcon(): ReactNode {
  return (
    <svg className={css.lock} viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.6" />
      <path d="M5.5 7V5.1a2.5 2.5 0 0 1 5 0V7" />
    </svg>
  )
}

/** Toggle the Session's Agent teamwork below the composer without crowding its tool row. */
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
  const lockDescriptionId = useId()
  if (team === undefined || addressed || listed) return null
  const locked = lock?.selection != null
  if (!team.enabled && locked) return null
  const toggle = (): void => {
    if (pending || locked) return
    setPending(true)
    setFailure(undefined)
    void setTeamMode(sessionId, !team.enabled).then((error) => {
      if (error !== null) setFailure(error)
    }, (reason: unknown) => {
      setFailure(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => { setPending(false) })
  }
  const content = team.enabled ? (
    <>
      <TeamIcon />
      <span className={css.label}>{t('team.label')}</span>
      <span className={css.state}>{t('team.stateOn')}</span>
    </>
  ) : <TeamIcon />
  const control = team.enabled && locked ? (
    <span className={css.badge} role="status"
      aria-label={t('team.toggleLocked', { state: t('team.on') })} aria-describedby={lockDescriptionId} title={t('team.locked')}>
      {content}<LockIcon />
    </span>
  ) : (
    <button type="button" role="switch" className={css.toggle + (team.enabled ? '' : ' ' + css.iconOnly)}
      aria-checked={team.enabled} aria-busy={pending || undefined}
      aria-label={t('team.toggle', { state: team.enabled ? t('team.on') : t('team.off') })}
      disabled={pending} title={team.enabled ? t('team.turnOff') : t('team.turnOn')}
      onClick={toggle}>
      {content}
    </button>
  )
  return (
    <span className={css.root}>
      {control}
      {team.enabled && locked && <span id={lockDescriptionId} className={css.srOnly}>{t('team.locked')}</span>}
      {failure !== undefined && <span className={css.error} role="alert" title={t('team.failed', { message: failure })}>
        {t('team.failed', { message: failure })}
      </span>}
    </span>
  )
}
