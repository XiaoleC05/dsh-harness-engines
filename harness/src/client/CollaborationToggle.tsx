/** Collaboration-mode row inside the model-selection menu. */
import { useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { NS } from './locales.ts'
import css from './CollaborationToggle.module.css'
import { Tooltip } from './Tooltip.tsx'

export interface CollaborationToggleInjected {
  /** Save one root Session's Agent teamwork mode. */
  setTeamMode(enabled: boolean): Promise<string | null>
}

export type CollaborationToggleProps = PropsRuntime<'conversation.input.model.options'>
  & PropsLocale<typeof NS> & InjectFace<CollaborationToggleInjected>

/** One visible '协作模式' button in the model/engine list. It toggles directly; locked Sessions stay read-only. */
export function CollaborationToggle({
  sessionId, useProjection, useSession, useSessions, locked, reportFailure, setTeamMode, t,
}: CollaborationToggleProps): ReactNode {
  // The harness package has no compile-time dependency on the host team plugin; read its projection structurally.
  const readProjection = useProjection as unknown as (key: string) => unknown
  const team = readProjection('agentTeam') as { readonly enabled: boolean } | undefined
  const lock = readProjection('modelSelectionLock') as { readonly selection?: unknown } | null | undefined
  const addressed = useSession(snapshot => snapshot.subagent !== null)
  const listed = useSessions(state => state.byId[sessionId as SessionId]?.origin === 'subagent')
  const [pending, setPending] = useState(false)
  if (addressed || listed) return null
  const sessionLocked = lock !== undefined && lock !== null && lock.selection != null
  const loading = team === undefined || lock === undefined
  const disabled = locked || pending || loading || sessionLocked
  const enabled = team?.enabled === true
  const stateText = sessionLocked ? t('team.lockedShort') : loading ? t('team.loadingShort') : pending ? t('team.saving') : enabled ? t('team.on') : t('team.off')
  const toggle = (): void => {
    if (disabled) return
    setPending(true)
    void setTeamMode(!enabled).then((error) => {
      if (error !== null) reportFailure(t('team.failed', { message: error }))
    }, (reason: unknown) => {
      reportFailure(t('team.failed', { message: reason instanceof Error ? reason.message : String(reason) }))
    }).finally(() => { setPending(false) })
  }
  const tip = sessionLocked ? t('team.locked') : loading ? t('team.loading') : enabled ? t('team.turnOff') : t('team.turnOn')
  return (
    <Tooltip label={tip} side="right" delayMs={250} maxWidth={300}>
      <span className={css.tipWrap} role="none">
        <button type="button" role="menuitem" className={css.row}
          data-team-state={sessionLocked ? 'locked' : loading ? 'loading' : enabled ? 'on' : 'off'}
          disabled={disabled} aria-busy={pending || loading || undefined}
          onClick={toggle}>
          <span className={css.label}>{t('team.modeLabel')}</span>
          <span className={css.state}>{stateText}</span>
        </button>
      </span>
    </Tooltip>
  )
}
