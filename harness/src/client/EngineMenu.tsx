/** Engine row and engine list inside the composer model menu. */

import { useState } from 'react'
import type { ReactNode } from 'react'
import { IconCheckOutlineRegular, IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { RouteSelection, ModelCatalogSnapshot } from './route.ts'
import { ENGINE_PANE_KEY, activeEngine, pickEngine, routeDetails } from './route.ts'
import type { NS } from './locales.ts'
import type {} from './projections.ts'
import css from './EngineMenu.module.css'

/** Catalog, selection, and lock callbacks supplied to the engine list. */
export interface EnginePaneInjected {
  hooks: { catalog: ObservableSnapshot<ModelCatalogSnapshot | null> }
  /** Record the chosen model. Null means success; otherwise the string is the failure. */
  selectEngine: (selection: RouteSelection) => Promise<string | null>
  /** Explicitly lock the displayed selection. Null means success; otherwise the string is the failure. */
  lockSelection: (selection: RouteSelection) => Promise<string | null>
}

/** Full props of the engine summary row. */
export type EngineRowProps = PropsRuntime<'conversation.input.model.options'> & PropsLocale<typeof NS>
  & InjectFace<Pick<EnginePaneInjected, 'hooks'>>

/** Full props of the engine list pane. */
export type EnginePaneProps = PropsRuntime<'conversation.input.model.pane'>
  & PropsLocale<typeof NS>
  & InjectFace<EnginePaneInjected>

function LockMark(): ReactNode {
  return (
    <svg className={css.lock} viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.6" />
      <path d="M5.5 7V5.1a2.5 2.5 0 0 1 5 0V7" />
    </svg>
  )
}

/**
 * Show the current engine and its selection state, then open its list.
 * A Session-locked row stays reachable so its read-only engine list remains available.
 * @param props - roster, pane navigation, and locale.
 * @returns the row when the host published an engine roster.
 */
export function EngineRow({ useProjection, useCatalog, locked: hostLocked, openPane, t }: EngineRowProps): ReactNode {
  const roster = useProjection('harnessEngines')
  const recorded = useProjection('modelSelection')?.next ?? null
  const lock = useProjection('modelSelectionLock')
  const catalog = useCatalog(value => value)
  const engines = catalog?.engines ?? roster?.engines ?? []
  const lockPending = lock === undefined
  const sessionLocked = lock?.selection != null
  // A blank Session inherits the Host default without a model/selection record.
  const selection = lock?.selection ?? recorded ?? catalog?.default ?? null
  const active = activeEngine(engines, selection?.provider)
  if (engines.length === 0 || active === undefined) return null
  const state = lockPending ? 'pending' : sessionLocked ? 'locked' : selection !== null ? 'selected' : 'unselected'
  const aria = lockPending
    ? t('engine.ariaPending', { engine: active.name })
    : sessionLocked
      ? t('engine.ariaLocked', { engine: active.name })
    : selection !== null
      ? t('engine.ariaSelected', { engine: active.name })
      : t('engine.ariaUnselected', { engine: active.name })
  return (
    <button
      type="button"
      role="menuitem"
      className={css.summary}
      data-model-menu-pane={ENGINE_PANE_KEY}
      data-engine-state={state}
      disabled={hostLocked || lockPending}
      title={lockPending ? t('engine.lockPending') : sessionLocked ? t('panel.locked') : t('engine.lockHint')}
      aria-label={aria}
      onClick={() => { openPane({ key: ENGINE_PANE_KEY, title: t('engine.menu') }) }}
    >
      <span className={css.label}>{t('engine.menu')}</span>
      <span className={css.value}>{active.name}</span>
      {lockPending ? (
        <span className={css.state} aria-busy="true">{t('engine.lockPending')}</span>
      ) : sessionLocked ? (
        <span className={css.locked}><LockMark />{t('engine.locked')}</span>
      ) : (
        <>
          <span className={css.state}>{selection !== null ? t('engine.selected') : t('engine.unselected')}</span>
          <IconChevronRightOutlineRegular className={css.chevron} aria-hidden="true" />
        </>
      )}
    </button>
  )
}

/**
 * List engines, record the chosen engine's model, and explicitly lock the displayed route.
 * Once the Session is locked, the same pane lists every engine as read-only.
 * @param props - roster, catalog, selection, lock action, and locale.
 * @returns the pane when the host published an engine roster or a locked selection.
 */
export function EnginePane({
  useProjection, useCatalog, locked: hostLocked, dismiss, reportFailure, selectEngine, lockSelection, t,
}: EnginePaneProps): ReactNode {
  const roster = useProjection('harnessEngines')
  const recorded = useProjection('modelSelection')?.next ?? null
  const lock = useProjection('modelSelectionLock')
  const catalog = useCatalog(value => value)
  const lockPending = lock === undefined
  const sessionLocked = lock?.selection != null
  const selection = lockPending ? null : lock?.selection ?? recorded ?? catalog?.default ?? null
  const engines = catalog?.engines ?? roster?.engines ?? []
  const groups = catalog?.groups ?? []
  const details = routeDetails({ engines, selection, groups })
  const active = activeEngine(engines, selection?.provider)
  const [pending, setPending] = useState<'select' | 'lock' | null>(null)
  if (engines.length === 0 && selection === null) return null
  if (lockPending) {
    return (
      <div className={css.pane} data-engine-state="pending">
        <div className={css.paneHead}>
          <span className={css.currentLabel}>{t('engine.current')}</span>
          <span className={css.state} role="status" aria-busy="true">{t('engine.lockPending')}</span>
        </div>
        {engines.length > 0 ? (
          <div className={css.list} role="menu" aria-label={t('engine.menu')}>
            {engines.map(engine => (
              <button key={engine.id} type="button" role="menuitemradio" aria-checked={false}
                className={css.option} disabled>
                <span className={css.name}>{engine.name}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    )
  }
  const engineName = details?.engine ?? selection?.provider
  const modelName = details?.model ?? selection?.model
  const effortName = details?.effort ?? t('engine.effortDefault')
  const choose = (id: string): void => {
    const engine = engines.find(entry => entry.id === id)
    if (engine === undefined || pending !== null || hostLocked || lockPending || sessionLocked) return
    const pick = pickEngine(engine, engines, selection, groups)
    if (pick.action === 'close') {
      dismiss()
      return
    }
    if (pick.action === 'none') return
    setPending('select')
    void selectEngine(pick.selection).then((failure) => {
      if (failure !== null) reportFailure(t('error.action', { message: failure }))
      // 保持面板打开，显式锁定只需再点一次。
    }, (error: unknown) => {
      reportFailure(t('error.action', { message: error instanceof Error ? error.message : String(error) }))
    }).finally(() => { setPending(null) })
  }
  const lockNow = (): void => {
    if (pending !== null || hostLocked || lockPending || sessionLocked || selection === null) return
    setPending('lock')
    void lockSelection(selection).then((failure) => {
      if (failure !== null) reportFailure(t('error.lock', { message: failure }))
    }, (error: unknown) => {
      reportFailure(t('error.lock', { message: error instanceof Error ? error.message : String(error) }))
    }).finally(() => { setPending(null) })
  }
  const summary = selection === null ? null : (
    <dl className={css.details}>
      <div className={css.detailRow}>
        <dt>{t('engine.field.engine')}</dt>
        <dd data-engine-detail="engine">{engineName}</dd>
      </div>
      <div className={css.detailRow}>
        <dt>{t('engine.field.model')}</dt>
        <dd data-engine-detail="model">{modelName}</dd>
      </div>
      <div className={css.detailRow}>
        <dt>{t('engine.field.effort')}</dt>
        <dd data-engine-detail="effort">{effortName}</dd>
      </div>
    </dl>
  )
  if (sessionLocked) {
    return (
      <div className={css.pane} data-engine-state="locked">
        {engines.length > 0 ? (
          <div className={css.list} role="menu" aria-label={t('engine.menu')}>
            {engines.map(engine => (
              <button
                key={engine.id}
                type="button"
                role="menuitemradio"
                aria-checked={engine.id === active?.id}
                className={css.option}
                disabled
              >
                <span className={css.name}>{engine.name}</span>
                <span className={css.locked}><LockMark />{t('engine.locked')}</span>
              </button>
            ))}
          </div>
        ) : summary}
      </div>
    )
  }
  return (
    <div className={css.pane} data-engine-state={selection === null ? 'unselected' : 'selected'}>
      <div className={css.paneHead}>
        <span className={css.currentLabel}>{t('engine.current')}</span>
        <span className={css.state} role="status">{selection === null ? t('engine.unselected') : t('engine.selected')}</span>
      </div>
      {summary ?? <p className={css.none}>{t('engine.none')}</p>}
      {engines.length > 0 && (
        <div className={css.list} role="menu" aria-label={t('engine.menu')}>
          {engines.map(engine => {
            const selected = engine.id === active?.id
            return (
              <button
                key={engine.id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={css.option}
                disabled={hostLocked || pending !== null}
                autoFocus={selected}
                onClick={() => { choose(engine.id) }}
              >
                <span className={css.name}>{engine.name}</span>
                <span className={css.check}>{selected ? <IconCheckOutlineRegular /> : null}</span>
              </button>
            )
          })}
        </div>
      )}
      <div className={css.actions}>
        <button
          type="button"
          className={css.primary}
          disabled={hostLocked || selection === null || pending !== null}
          aria-busy={pending === 'lock' || undefined}
          title={selection === null ? t('engine.lockNeedSelection') : t('engine.lockHint')}
          onClick={lockNow}
        >
          <LockMark />
          {pending === 'lock' ? t('engine.locking') : t('engine.lock')}
        </button>
      </div>
      <p className={css.hint}>{selection === null ? t('engine.lockNeedSelection') : t('engine.lockHint')}</p>
    </div>
  )
}
