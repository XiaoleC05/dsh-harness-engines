/** Session-local child activity in the right side of the conversation header. */
import { useEffect, useId, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState, SessionProjectionMap } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import { IconAgentsOutlineRegular, MenuSurface, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HarnessSubagent } from '../preferences.ts'
import { activeSubagent, type ProcessSnapshot } from './processes.ts'
import type { NS } from './locales.ts'
import css from './SubagentBar.module.css'

type LiveStatus = ReadonlyMap<SessionId, {
  running: boolean | undefined
  pendingInteraction?: unknown
  completionFailed?: boolean
}>

export type SubagentBarProps = PropsRuntime<'conversation.session.header.utilities'> & PropsLocale<typeof NS>
  & InjectFace<{ hooks: { processes: ObservableSnapshot<ProcessSnapshot> } }>
  & { useSessionStatus?: SnapshotSelectorHook<LiveStatus> }

type Activity = { id: string; name?: string; status: HarnessSubagent['status'] | 'idle' }

/** Follow only catalogs reachable from this session. Reading them never opens a child. */
function hostActivities(
  sessionId: SessionId, catalog: SessionProjectionMap['subagentCatalog'] | undefined,
  { byId, projectionsBySession }: SessionListState, live: LiveStatus | undefined,
): Activity[] {
  const agents: Activity[] = []
  const seen = new Set([sessionId])
  const queue = [...(catalog ?? [])]
  for (const child of queue) {
    if (seen.has(child.id)) continue
    seen.add(child.id)
    const external = child.mode === 'external'
    const summary = byId[child.id]
    const current = live?.get(child.id)
    const completed = summary?.projectionValues?.subagentTiming?.lastTurnCompleted
    const name = ('name' in child && child.name) || child.label || summary?.title
    const status = external ? 'idle'
      : current?.pendingInteraction ? 'waiting'
      : (current?.running ?? summary?.running) ? 'running'
      : current?.completionFailed ? 'failed'
      : completed === true ? 'completed' : completed === false ? 'stopped' : 'idle'
    agents.push({ id: child.id, status, ...name ? { name } : {} })
    if (!external) queue.push(...(projectionsBySession[child.id]?.values.subagentCatalog ?? []))
  }
  return agents
}

/** Show the current session's known agents even if its engine has no active commands. */
export function SubagentBar(props: SubagentBarProps) {
  const { sessionId, useProjection, useSessions, useProcesses, useSessionStatus, useDocumentPortal, t } = props
  const catalog = useProjection('subagentCatalog')
  const sessions = useSessions(value => catalog?.length ? value : undefined)
  const live = useSessionStatus?.(value => catalog?.length ? value : undefined)
  const external = useProcesses(value => value.engine?.subagents)
  const agents = new Map<string, Activity>()
  if (sessions) {
    for (const row of hostActivities(sessionId, catalog, sessions, live)) agents.set(row.id, row)
  }
  for (const row of external ?? []) {
    const known = agents.get(row.id)
    agents.set(row.id, known ? { ...known, ...row } : row)
  }
  const rows = Array.from(agents.values(), (row, index) => ({
    ...row, name: row.name || t('agents.unnamed', { index: index + 1 }),
  }))
  const active = rows.filter(activeSubagent)
  const first = active.find(row => row.status === 'waiting') ?? active[0]
  const summary = t('agents.summary', { active: active.length, total: rows.length })
  const label = t('agents.label')
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const anchorName = `--harness-agents-${useId().replace(/[^\w-]/g, '')}`
  const [open, setOpen] = useState(false)
  useEffect(() => { setOpen(false) }, [sessionId])
  const Portal = useDocumentPortal()
  useDismissOnOutsidePointer(trigger, open, setOpen, panel)

  return <>
    <button type="button" ref={trigger} className={css.bar} style={{ anchorName }}
      aria-label={`${label} · ${summary}`} aria-expanded={open} aria-haspopup="dialog"
      title={rows.length ? `${label} · ${summary}` : t('agents.empty')}
      data-status={first?.status} onClick={() => setOpen(!open)}>
      <IconAgentsOutlineRegular size={15} aria-hidden="true" />
      <span className={css.caption}>{label}</span>
      <span className={css.count}>{active.length}{rows.length > 0 && `/${rows.length}`}</span>
      {first && <span className={css.preview}>
        <bdi>{first.name}</bdi><span className={css.status}>{t(`agents.${first.status}`)}</span>
      </span>}
    </button>
    {open && <Portal onKeyDown={event => {
      if (event.key === 'Escape') {
        setOpen(false)
        trigger.current?.focus()
      }
    }}>
      <MenuSurface ref={panel} className={css.panel} role="dialog" aria-label={label}
        style={{ positionAnchor: anchorName }} tabIndex={-1} autoFocus>
        <div className={css.heading}><strong>{label}</strong>{rows.length > 0 && <span>{summary}</span>}</div>
        {rows.length === 0 ? <div className={css.empty}>{t('agents.empty')}</div> :
          <ul className={css.list}>
            {[...active, ...rows.filter(row => !activeSubagent(row))].map(row =>
              <li key={row.id} data-status={row.status}>
                <bdi title={row.name}>{row.name}</bdi>
                <span className={css.status}>{t(`agents.${row.status}`)}</span>
              </li>)}
          </ul>}
      </MenuSurface>
    </Portal>}
  </>
}
