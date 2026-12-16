/** Engine row and engine list inside the composer model menu. */

import { useState } from 'react'
import type { ReactNode } from 'react'
import { IconCheckOutlineRegular, IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { RouteSelection, ModelCatalogSnapshot } from './route.ts'
import { ENGINE_PANE_KEY, activeEngine, pickEngine } from './route.ts'
import type { NS } from './locales.ts'
import type {} from './projections.ts'
import css from './EngineMenu.module.css'

/** Catalog and selection callback supplied to the engine list. */
export interface EnginePaneInjected {
  hooks: { catalog: ObservableSnapshot<ModelCatalogSnapshot | null> }
  /** Record the chosen model. Null means success; otherwise the string is the failure. */
  selectEngine: (selection: RouteSelection) => Promise<string | null>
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
 * Show the current engine and open its list.
 * @param props - roster, pane navigation, and locale.
 * @returns the row when the host published an engine roster.
 */
export function EngineRow({ useProjection, useCatalog, locked, openPane, t }: EngineRowProps): ReactNode {
  const roster = useProjection('harnessEngines')
  const selection = useProjection('modelSelection')
  const lock = useProjection('modelSelectionLock')
  const catalog = useCatalog(value => value)
  const engines = catalog?.engines ?? roster?.engines ?? []
  // A blank Session inherits the Host default without a model/selection record.
  const active = activeEngine(engines, lock?.selection?.provider ?? selection?.next?.provider ?? catalog?.default?.provider)
  if (engines.length === 0 || active === undefined) return null
  return (
    <button
      type="button"
      role="menuitem"
      className={css.summary}
      data-model-menu-pane={ENGINE_PANE_KEY}
      disabled={locked || !!lock?.selection}
      title={lock?.selection ? t('panel.locked') : undefined}
      aria-label={t(lock?.selection ? 'engine.ariaLocked' : 'engine.aria', { engine: active.name })}
      onClick={() => { openPane({ key: ENGINE_PANE_KEY, title: t('engine.menu') }) }}
    >
      <span className={css.label}>{t('engine.menu')}</span>
      <span className={css.value}>{active.name}</span>
      {lock?.selection ? <span className={css.locked}><LockMark />{t('engine.locked')}</span>
        : <IconChevronRightOutlineRegular className={css.chevron} aria-hidden="true" />}
    </button>
  )
}

/**
 * List engines and record the chosen engine's model.
 * @param props - roster, catalog, selection, and locale.
 * @returns the list when the host published an engine roster.
 */
export function EnginePane({
  useProjection, useCatalog, locked, dismiss, reportFailure, selectEngine, t,
}: EnginePaneProps): ReactNode {
  const roster = useProjection('harnessEngines')
  const recorded = useProjection('modelSelection')?.next
  const lock = useProjection('modelSelectionLock')
  const catalog = useCatalog(value => value)
  const selection = lock?.selection ?? recorded ?? catalog?.default ?? null
  const engines = catalog?.engines ?? roster?.engines ?? []
  const active = activeEngine(engines, selection?.provider)
  const [pending, setPending] = useState(false)
  if (engines.length === 0) return null
  const choose = (id: string): void => {
    const engine = engines.find(entry => entry.id === id)
    if (engine === undefined || pending || locked || lock?.selection) return
    const pick = pickEngine(engine, engines, selection, catalog?.groups ?? [])
    if (pick.action === 'close') {
      dismiss()
      return
    }
    if (pick.action === 'none') return
    setPending(true)
    void selectEngine(pick.selection).then((failure) => {
      if (failure !== null) reportFailure(t('error.action', { message: failure }))
      else dismiss()
    }, (error: unknown) => {
      reportFailure(t('error.action', { message: error instanceof Error ? error.message : String(error) }))
    }).finally(() => { setPending(false) })
  }
  return (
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
            disabled={locked || !!lock?.selection || pending}
            title={lock?.selection ? t('panel.locked') : undefined}
            autoFocus={selected}
            onClick={() => { choose(engine.id) }}
          >
            <span className={css.name}>{engine.name}</span>
            <span className={css.check}>{selected ? <IconCheckOutlineRegular /> : null}</span>
          </button>
        )
      })}
    </div>
  )
}
