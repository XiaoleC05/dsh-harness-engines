/** Collaboration-mode row inside the model-selection menu. */
import { useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { NS } from './locales.ts'
import css from './CollaborationToggle.module.css'
import { Tooltip } from './Tooltip.tsx'

export interface CollaborationToggleInjected {
  /** Save one root Session's Agent teamwork mode. */
  setTeamMode(enabled: boolean): Promise<string | null>
}

export type CollaborationToggleProps = PropsRuntime<'conversation.input.model.options'>
  & PropsLocale<typeof NS> & InjectFace<CollaborationToggleInjected>

/** The '协作模式' row in the model/engine list, using the host's native Switch control. */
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
  const toggle = (next: boolean): void => {
    if (disabled) return
    setPending(true)
    void setTeamMode(next).then((error) => {
      if (error !== null) reportFailure(t('team.failed', { message: error }))
    }, (reason: unknown) => {
      reportFailure(t('team.failed', { message: reason instanceof Error ? reason.message : String(reason) }))
    }).finally(() => { setPending(false) })
  }
  const tip = sessionLocked ? t('team.locked') : loading ? t('team.loading') : enabled ? t('team.turnOff') : t('team.turnOn')
  return (
    <Tooltip label={tip} side="right" delayMs={250} maxWidth={300}>
      <div className={css.row}
        data-team-state={sessionLocked ? 'locked' : loading ? 'loading' : enabled ? 'on' : 'off'}
        aria-busy={pending || loading || undefined}>
        <span className={css.label}>{t('team.modeLabel')}</span>
        <Switch className={css.toggle} checked={enabled} disabled={disabled}
          label={t('team.toggle', { state: enabled ? t('team.on') : t('team.off') })}
          onChange={toggle} />
      </div>
    </Tooltip>
  )
}
