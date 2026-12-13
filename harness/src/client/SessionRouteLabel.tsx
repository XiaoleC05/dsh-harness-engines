/**
 * Read-only session header chip: the engine, model, and reasoning effort currently in use.
 */
import type { ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ModelCatalogSnapshot } from './route.ts'
import { routeSummary } from './route.ts'
import type { NS } from './locales.ts'
import type {} from './projections.ts'
import css from './SessionRouteLabel.module.css'

/** Catalog used to replace model and effort ids with display names. */
export interface SessionRouteLabelInjected {
  hooks: { catalog: ObservableSnapshot<ModelCatalogSnapshot | null> }
}

/** Full component props. */
export type SessionRouteLabelProps =
  PropsRuntime<'conversation.session.header.actions'>
  & PropsLocale<typeof NS>
  & InjectFace<SessionRouteLabelInjected>

/**
 * Render the current engine, model, and reasoning effort beside the session title.
 * @param props - projections, catalog, and locale.
 * @returns the chip, or null before a selection exists.
 */
export function SessionRouteLabel({
  sessionId, useProjection, useSession, useSessions, useCatalog, t,
}: SessionRouteLabelProps): ReactNode {
  const roster = useProjection('harnessEngines')
  const lock = useProjection('modelSelectionLock')
  const recorded = useProjection('modelSelection')?.next ?? null
  const catalog = useCatalog(value => value)
  const addressed = useSession(snapshot => snapshot.subagent !== null)
  const listed = useSessions(state => state.byId[sessionId]?.origin === 'subagent')
  const selection = lock?.selection ?? recorded ?? (addressed || listed ? null : catalog?.default ?? null)
  const summary = routeSummary({
    engines: roster?.engines,
    selection,
    groups: catalog?.groups ?? [],
  })
  if (summary === undefined) return null
  return (
    <span className={css.label} title={summary} aria-label={t('header.aria', { summary })}>
      {summary}
    </span>
  )
}
