/** 会话标题仅保留路由，活动由原生面板管理。 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { IconWarningOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostRouteState, ModelCatalogSnapshot } from './route.ts'
import { mergeEngineChoices, routeDetails } from './route.ts'
import type { NS } from './locales.ts'
import type {} from './projections.ts'
import css from './SessionRouteLabel.module.css'
import { Tooltip } from './Tooltip.tsx'

/** A fresh identity on every plugin reload forces the lock effect to clean up stale DOM state. */
const MODEL_SEAT_LOCK_EPOCH = Symbol('harness model seat lock')

export interface SessionStatusInjected {
  hooks: {
    catalog: ObservableSnapshot<ModelCatalogSnapshot | null>
    /** The Host model directory's effective current selection, shared with the native model trigger. */
    hostRoute: ObservableSnapshot<HostRouteState>
  }
}

type StatusProps = PropsLocale<typeof NS> & InjectFace<SessionStatusInjected>
export type SessionRouteLabelProps = PropsRuntime<'conversation.session.header.actions'> & StatusProps

/** An unbound subagent does not inherit the main session's default model. */
function useSessionRoute({
  sessionId, useProjection, useSession, useSessions, useCatalog, useHostRoute,
}: SessionRouteLabelProps) {
  const lock = useProjection('modelSelectionLock')
  const recorded = useProjection('modelSelection')?.next ?? null
  const catalog = useCatalog(value => value)
  const hostCurrent = useHostRoute?.(state => state.current)
  const addressed = useSession(snapshot => snapshot.subagent !== null)
  const listed = useSessions(state => state.byId[sessionId]?.origin === 'subagent')
  const selection = hostCurrent !== undefined
    ? hostCurrent
    : lock?.selection ?? recorded ?? (addressed || listed ? null : catalog?.default ?? null)
  return { selection, groups: catalog?.groups ?? [], engines: catalog?.engines, locked: !!lock?.selection }
}

export function SessionRouteLabel(props: SessionRouteLabelProps): ReactNode {
  const roster = props.useProjection('harnessEngines')
  const route = useSessionRoute(props)
  const engines = mergeEngineChoices(route.engines, roster?.engines)
  const details = routeDetails({ ...route, engines })
  const noticeSeq = useRef(0)
  const [lockNotice, setLockNotice] = useState<{ seq: number; anchor: HTMLElement | null } | null>(null)
  useLockedModelSeat(route.locked, button => {
    noticeSeq.current += 1
    setLockNotice({ seq: noticeSeq.current, anchor: button.closest<HTMLElement>('[data-composer-card]') })
  })
  useEffect(() => { if (!route.locked) setLockNotice(null) }, [route.locked])
  if (details === undefined) return null
  const parts = [details.engine, details.model, details.effort].filter((part): part is string => part !== undefined)
  const summary = parts.join('，')
  const segments = [details.engine, details.model, details.effort]
  return (
    <>
      <Tooltip label={route.locked ? `${summary}（${props.t('panel.locked')}）` : summary} side="bottom" delayMs={250} maxWidth={360}>
        <span className={css.label} aria-label={props.t('header.aria', { summary })}>
          {segments.map((part, index) => part === undefined ? null : (
            <span key={index} className={css.part} data-route-detail={['engine', 'model', 'effort'][index]}>{part}</span>
          ))}
        </span>
      </Tooltip>
      {lockNotice === null ? null : (
        <Toast key={lockNotice.seq} text={props.t('panel.locked')} icon={<IconWarningOutlineRegular />}
          anchor={lockNotice.anchor} holdMs={4000}
          onDone={() => setLockNotice(current => current?.seq === lockNotice.seq ? null : current)} />
      )}
    </>
  )
}

/** Keep the locked host model seat in its native tone and hover frame; activation shows the lock notice. */
function useLockedModelSeat(locked: boolean, showLocked: (button: HTMLButtonElement) => void): void {
  const showLockedRef = useRef(showLocked)
  showLockedRef.current = showLocked
  useEffect(() => {
    if (!locked || typeof document === 'undefined') return
    type Saved = { ariaDisabled: string | null; onBlock: (event: Event) => void }
    const owned = new Map<HTMLButtonElement, Saved>()
    const block = (event: Event): void => {
      if (event.type === 'keydown') {
        const key = (event as KeyboardEvent).key
        if (key !== 'Enter' && key !== ' ') return
      }
      event.preventDefault()
      event.stopImmediatePropagation()
      showLockedRef.current(event.currentTarget as HTMLButtonElement)
    }
    const seal = (): void => {
      for (const button of document.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')) {
        if (button.querySelector('[data-model-id]') === null) continue
        if (!owned.has(button)) {
          owned.set(button, { ariaDisabled: button.getAttribute('aria-disabled'), onBlock: block })
          button.addEventListener('click', block, true)
          button.addEventListener('keydown', block, true)
        }
        // alpha.23 wrote these legacy lock styles; clear them on hot reload so hover works again.
        if (button.style.pointerEvents === 'none') button.style.pointerEvents = ''
        if (button.tabIndex === -1) button.removeAttribute('tabindex')
        if (button.getAttribute('aria-disabled') !== 'true') button.setAttribute('aria-disabled', 'true')
        if (!button.hasAttribute('data-harness-model-locked')) button.setAttribute('data-harness-model-locked', '')
      }
    }
    const release = (): void => {
      for (const [button, saved] of owned) {
        button.removeEventListener('click', saved.onBlock, true)
        button.removeEventListener('keydown', saved.onBlock, true)
        if (saved.ariaDisabled === null) button.removeAttribute('aria-disabled')
        else button.setAttribute('aria-disabled', saved.ariaDisabled)
        button.removeAttribute('data-harness-model-locked')
      }
      owned.clear()
    }
    seal()
    if (typeof MutationObserver === 'undefined') return release
    const observer = new MutationObserver(seal)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-disabled', 'data-harness-model-locked'] })
    return () => { observer.disconnect(); release() }
  }, [locked, MODEL_SEAT_LOCK_EPOCH])
}
