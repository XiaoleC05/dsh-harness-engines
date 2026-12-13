/**
 * Session route and processes in the header, context usage in the composer dock.
 */
import type { ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { IconBranchOutlineRegular, IconTerminalOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ContextLength } from './ContextLength.tsx'
import type { ProcessSnapshot } from './processes.ts'
import type { ModelCatalogSnapshot } from './route.ts'
import { routeSummary } from './route.ts'
import type { NS } from './locales.ts'
import type {} from './projections.ts'
import css from './SessionRouteLabel.module.css'

/** Both surfaces read the same model catalog and live engine snapshot. */
export interface SessionStatusInjected {
  hooks: {
    catalog: ObservableSnapshot<ModelCatalogSnapshot | null>
    processes: ObservableSnapshot<ProcessSnapshot>
  }
}

type StatusProps = PropsLocale<typeof NS> & InjectFace<SessionStatusInjected>
export type SessionRouteLabelProps = PropsRuntime<'conversation.session.header.actions'> & StatusProps
type ComposerContextProps = PropsRuntime<'conversation.composer.dock'> & StatusProps

/** An unbound subagent does not inherit the main session's default model. */
function useSessionRoute({
  sessionId, useProjection, useSession, useSessions, useCatalog,
}: SessionRouteLabelProps | ComposerContextProps) {
  const lock = useProjection('modelSelectionLock')
  const recorded = useProjection('modelSelection')?.next ?? null
  const catalog = useCatalog(value => value)
  const addressed = useSession(snapshot => snapshot.subagent !== null)
  const listed = useSessions(state => state.byId[sessionId]?.origin === 'subagent')
  const selection = lock?.selection ?? recorded ?? (addressed || listed ? null : catalog?.default ?? null)
  return { selection, groups: catalog?.groups ?? [] }
}

/** Context readings sit beside the composer's session statistics. */
export function ComposerContext(props: ComposerContextProps): ReactNode {
  const route = useSessionRoute(props)
  const engine = props.useProcesses(value => value.engine)
  return <ContextLength {...route} useProjection={props.useProjection} t={props.t}
    liveWindow={engine?.contextWindow} liveUsed={engine?.contextUsed} />
}

/** Render the route and process counts beside the session title. */
export function SessionRouteLabel(props: SessionRouteLabelProps): ReactNode {
  const { useProjection, useProcesses, t } = props
  const roster = useProjection('harnessEngines')
  const route = useSessionRoute(props)
  const processes = useProcesses(value => value)
  const summary = routeSummary({ engines: roster?.engines, ...route })
  return (
    <span className={css.readout}>
      {summary === undefined ? null : (
        <span className={css.label} title={summary} aria-label={t('header.aria', { summary })}>
          {summary}
        </span>
      )}
      <ProcessCounts {...processes} t={t} />
    </span>
  )
}

/** One long-lived engine plus the session's active host jobs. Children exclude that engine. */
function ProcessCounts({ engine, jobs, t }: ProcessSnapshot & PropsLocale<typeof NS>): ReactNode {
  if (engine === null && jobs === 0) return null
  const background = jobs + (engine === null ? 0 : 1)
  const title = [
    engine === null ? null : t(engine.busy ? 'process.busy' : 'process.idle', { engine: engine.engine }),
    jobs > 0 ? t('process.jobs', { count: jobs }) : null,
    engine === null ? null : t('process.commands', { count: engine.children }),
  ].filter(Boolean).join(' · ')
  return (
    <span className={css.processes} title={title}>
      <span className={css.counter} aria-label={`${t('process.background')} ${background}`}>
        <span className={css.icon} aria-hidden="true"><IconTerminalOutlineRegular size={14} /></span>
        <span className={css.caption}>{t('process.background')}</span>
        {background}
      </span>
      {engine === null ? null : (
        <span className={css.counter} aria-label={`${t('process.children')} ${engine.children}`}>
          <span className={css.icon} aria-hidden="true"><IconBranchOutlineRegular size={14} /></span>
          <span className={css.caption}>{t('process.children')}</span>
          {engine.children}
        </span>
      )}
    </span>
  )
}
