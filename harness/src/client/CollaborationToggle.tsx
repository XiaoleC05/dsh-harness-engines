/** Composer-row Agent teamwork switch beside the model seat. */
import { useState, type ReactNode } from 'react'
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

export type CollaborationToggleProps = PropsRuntime<'conversation.input.left'>
  & PropsLocale<typeof NS> & InjectFace<CollaborationToggleInjected>

/** Show and toggle the Session-owned Agent teamwork mode without opening the model menu. */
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
  if (team === undefined || addressed || listed) return null
  const locked = lock?.selection != null
  const state = team.enabled ? t('team.on') : t('team.off')
  const stateLabel = locked ? t('team.stateLocked', { state }) : state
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
  return (
    <span className={css.root}>
      <button type="button" role="switch" className={css.toggle} aria-checked={team.enabled}
        aria-label={locked ? t('team.toggleLocked', { state }) : t('team.toggle', { state })} aria-busy={pending || undefined}
        disabled={locked || pending} title={locked ? t('team.locked') : t('team.description')}
        onClick={toggle}>
        <span className={css.label}>{t('team.label')}</span>
        <span className={css.state}>{stateLabel}</span>
      </button>
      {failure !== undefined && <span className={css.error} role="alert" title={t('team.failed', { message: failure })}>
        {t('team.failed', { message: failure })}
      </span>}
    </span>
  )
}
