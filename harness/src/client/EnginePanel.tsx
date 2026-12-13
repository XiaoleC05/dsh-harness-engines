/**
 * Resident engine panel: the sidebar launcher's page. Read-only — it lists every
 * engine the host published and marks the one the main Session is bound to.
 * Switching stays in the composer's model menu, which owns that decision.
 */
import type { ReactNode } from 'react'
import { IconCheckOutlineRegular, IconHubOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ModelCatalogSnapshot } from './route.ts'
import { activeEngine, routeSummary } from './route.ts'
import type { NS } from './locales.ts'
import type {} from './projections.ts'
import type {} from './panel-slots.ts'
import css from './EnginePanel.module.css'

/** Panel id shared by the `main` occupant and the sidebar launcher. */
export const PANEL_ID = 'harness-engines' as MainPanelId

/** Catalog the panel reads to name models and efforts. */
export interface EnginePanelInjected {
  hooks: { catalog: ObservableSnapshot<ModelCatalogSnapshot | null> }
}

/** Full props of the panel body. */
export type EnginePanelBodyProps =
  PropsRuntime<'harness.panel'>
  & PropsLocale<typeof NS>
  & InjectFace<EnginePanelInjected>

/** Full props of the panel frame that owns the body slot. */
export type EnginePanelFrameProps =
  PropsRuntime<'main'>
  & PropsRenderSlots<'harness.panel'>

/**
 * Render the panel body slot inside the main column.
 * @param props - the declared body slot.
 * @returns the body, or nothing while no registration exists.
 */
export function EnginePanelFrame({ renderSlot }: EnginePanelFrameProps): ReactNode {
  return <div className={css.frame}>{renderSlot('harness.panel', {})}</div>
}

/**
 * Show the engine roster of the main Session and which one it is bound to.
 * @param props - projections, catalog, and locale.
 * @returns the roster, or the reason there is nothing to show.
 */
export function EnginePanelBody({ sessionId, useProjection, useCatalog, t }: EnginePanelBodyProps): ReactNode {
  const roster = useProjection('harnessEngines')
  const recorded = useProjection('modelSelection')?.next ?? null
  const lock = useProjection('modelSelectionLock')
  const catalog = useCatalog(value => value)
  if (sessionId === undefined) return <p className={css.empty}>{t('panel.noSession')}</p>
  const engines = roster?.engines ?? []
  if (engines.length === 0) return <p className={css.empty}>{t('panel.empty')}</p>
  const selection = lock?.selection ?? recorded
  const active = selection === null ? undefined : activeEngine(engines, selection.provider)
  const summary = routeSummary({ engines, selection, groups: catalog?.groups ?? [] })
  const locked = lock !== null && lock !== undefined
  return (
    <section className={css.panel} aria-label={t('panel.title')}>
      <header className={css.head}>
        <h2 className={css.title}>{t('panel.title')}</h2>
        <p className={css.summary}>{summary ?? t('panel.unbound')}</p>
      </header>
      <ul className={css.list}>
        {engines.map((engine) => {
          const selected = engine.id === active?.id
          return (
            <li key={engine.id} className={css.option} aria-current={selected ? 'true' : undefined}>
              <span className={css.name}>{engine.name}</span>
              <span className={css.detail}>
                {selected && selection !== null
                  ? `${selection.provider}/${selection.model}`
                  : engine.provider === '' ? t('panel.native') : `${engine.provider}/${engine.model}`}
              </span>
              <span className={css.check} aria-hidden="true">
                {selected ? <IconCheckOutlineRegular size={14} /> : null}
              </span>
            </li>
          )
        })}
      </ul>
      <p className={css.hint}>{locked ? t('panel.locked') : t('panel.hint')}</p>
    </section>
  )
}

/**
 * Sidebar launcher icon of the engine panel.
 * @param props - requested square edge.
 * @returns the hub glyph.
 */
export function EnginePanelIcon({ size }: { size: number }): ReactNode {
  return <IconHubOutlineRegular size={size} />
}
