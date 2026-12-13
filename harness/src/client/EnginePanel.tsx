/** Engine defaults and provider models are profile settings, independent of the conversation lock. */
import { useEffect, useState, type ReactNode } from 'react'
import { IconCheckOutlineRegular, IconHubOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { EngineActions, EngineDocument, EnginePreferences, ModelRow } from '../preferences.ts'
import { activeEngine, contextWindowOf, NATIVE_ENGINE_ID, routeSummary, type ModelCatalogSnapshot, type RouteSelection } from './route.ts'
import { EngineEditor } from './EngineEditor.tsx'
import type { NS, HarnessKey } from './locales.ts'
import type {} from './projections.ts'
import type {} from './panel-slots.ts'
import css from './EnginePanel.module.css'

export const PANEL_ID = 'harness-engines' as MainPanelId

export interface EnginePanelInjected {
  hooks: { catalog: ObservableSnapshot<ModelCatalogSnapshot | null> }
  actions: EngineActions
  selectModel?: (selection: RouteSelection) => Promise<string | null>
}

export type EnginePanelBodyProps = PropsRuntime<'harness.panel'> & PropsLocale<typeof NS> & InjectFace<EnginePanelInjected>
export type EnginePanelFrameProps = PropsRuntime<'main'> & PropsRenderSlots<'harness.panel'>

export function EnginePanelFrame({ renderSlot }: EnginePanelFrameProps): ReactNode {
  return <div className={css.frame}>{renderSlot('harness.panel', {})}</div>
}

export function EnginePanelBody({
  sessionId, useProjection, useCatalog, t, actions, selectModel,
}: EnginePanelBodyProps): ReactNode {
  const roster = useProjection('harnessEngines')
  const recorded = useProjection('modelSelection')?.next ?? null
  const lock = useProjection('modelSelectionLock')
  const catalog = useCatalog(value => value)
  const [doc, setDoc] = useState<EngineDocument>()
  const [focus, setFocus] = useState<string>()
  const [refresh, setRefresh] = useState(0)
  const [pending, setPending] = useState(true)
  const [editing, setEditing] = useState(false)
  const [notice, setNotice] = useState<HarnessKey>()
  const [error, setError] = useState<HarnessKey>()
  useEffect(() => {
    let live = true
    setPending(true)
    setError(undefined)
    setNotice(undefined)
    void actions.load().then(value => {
      if (live) setDoc(value)
    }, () => { if (live) setError('settings.loadError') }).finally(() => {
      if (live) setPending(false)
    })
    return () => { live = false }
  }, [actions, refresh])
  const engines = doc?.engines ?? catalog?.engines ?? roster?.engines ?? []
  const selection = sessionId === undefined ? null : lock?.selection ?? recorded
  const active = selection === null ? undefined : activeEngine(engines, selection.provider)
  const summary = routeSummary({ engines, selection, groups: catalog?.groups ?? [] })
  const locked = lock != null
  const current = doc?.engines.find(row => row.id === (focus ?? active?.id)) ?? doc?.engines[0]
  const providers = doc?.providers.filter(row => row.engine === current?.id) ?? []
  const nativeRows = (): ModelRow[] => (catalog?.groups ?? []).flatMap(group =>
    activeEngine(engines, group.id)?.id === NATIVE_ENGINE_ID
      ? group.models.map(model => {
        const limit = contextWindowOf(model)
        return {
          id: model.id, name: model.name, provider: group.id,
          ...limit && { contextWindow: limit },
          ...model.reasoning?.defaultEffort && { defaultEffort: model.reasoning.defaultEffort },
        }
      }) : [])
  const start = (): void => {
    setPending(true)
    setError(undefined)
    setNotice(undefined)
  }
  const save = async (preferences: EnginePreferences): Promise<boolean> => {
    if (pending || doc?.revision == null) return false
    start()
    try {
      setDoc(await actions.save(preferences, doc.revision))
      setNotice('settings.saved')
      setEditing(false)
      return true
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      setError(code === 'conflict' ? 'settings.conflict' : code === 'invalid' ? 'settings.invalid' : 'settings.saveError')
      return false
    } finally { setPending(false) }
  }
  const applyModel = async (row: ModelRow) => {
    if (!selectModel || pending || locked || sessionId === undefined) return
    start()
    try {
      const failure = await selectModel({
        provider: row.provider, model: row.id, ...row.defaultEffort && { reasoningEffort: row.defaultEffort },
      })
      if (failure) setError('settings.selectError')
      else setNotice('settings.savedSelection')
    } catch { setError('settings.selectError') }
    finally { setPending(false) }
  }
  const open = async () => {
    start()
    try { await actions.openSwitch() }
    catch { setError('settings.openError') }
    finally { setPending(false) }
  }
  return (
    <section className={css.panel} aria-label={t('panel.title')}>
      <header className={css.head}>
        <div className={css.grow}>
          <h2 className={css.title}>{t('panel.title')}</h2>
          <p className={css.hint}>{summary ?? (sessionId ? t('panel.unbound') : t('panel.noSession'))}</p>
        </div>
        <button type="button" disabled={pending || editing} onClick={() => setRefresh(value => value + 1)}>
          {t('settings.refresh')}
        </button>
      </header>
      {pending && !doc && <p role="status">{t('settings.loading')}</p>}
      {!pending && !error && !engines.length && <p>{t('panel.empty')}</p>}
      <div className={css.layout}>
        <ul className={css.list}>
          {engines.map(engine => {
            const selected = engine.id === active?.id
            const detail = selected && selection
              ? selection.provider + '/' + selection.model
              : engine.provider === '' ? t('panel.native') : engine.provider + '/' + engine.model
            return (
              <li key={engine.id} aria-current={selected ? 'true' : undefined}>
                <button type="button" className={css.option} aria-pressed={current?.id === engine.id}
                  disabled={!doc || pending || editing} title={editing ? t('settings.pending') : detail}
                  onClick={() => { setFocus(engine.id); setNotice(undefined); setError(undefined) }}>
                  <span className={css.grow}>
                    <strong>{engine.name}</strong>
                    <span className={css.detail}>{detail}</span>
                  </span>
                  {selected && <span className={css.check} aria-label={t('settings.current')}><IconCheckOutlineRegular size={15} /></span>}
                </button>
              </li>
            )
          })}
        </ul>
        <div className={css.content}>
          {locked && <p className={css.hint}>{t('settings.locked')}</p>}
          {doc?.revision === null && <p className={css.hint}>{t('settings.readonly')}</p>}
          {error && <p role="alert" className={css.error}>{t(error)}</p>}
          {notice && <p role="status" className={css.notice}>{t(notice)}</p>}
          {doc && current && <>
            <EngineEditor key={current.id + '/' + String(doc.revision) + '/' + String(refresh)}
              engine={current} models={current.id === NATIVE_ENGINE_ID ? nativeRows() : current.models}
              selection={selection} writable={doc.revision !== null} pending={pending}
              onEdit={dirty => {
                if (dirty) setFocus(current.id)
                setEditing(dirty)
                setNotice(undefined)
                if (error !== 'settings.conflict') setError(undefined)
              }}
              onSave={save} t={t}
              {...!locked && selectModel && sessionId !== undefined ? { onSelect: applyModel } : {}} />
            {(providers.length > 0 || doc.canOpenSwitch) && <section className={css.switch}>
              <div className={css.bar}>
                <h3>CC Switch</h3>
                {doc.canOpenSwitch && <button type="button" disabled={pending} onClick={() => { void open() }}>{t('settings.open')}</button>}
              </div>
              {providers.length > 0 && <>
                <div className={css.providers}>
                  {providers.map((row, index) => (
                    <span key={index} data-active={row.current}>
                      {row.current && <IconCheckOutlineRegular size={14} />}{row.name}
                      {row.current && <span className={css.hint}>{t('settings.current')}</span>}
                    </span>
                  ))}
                </div>
                <p className={css.hint}>{t('settings.providers')}</p>
              </>}
            </section>}
          </>}
        </div>
      </div>
    </section>
  )
}

export function EnginePanelIcon({ size }: { size: number }): ReactNode {
  return <IconHubOutlineRegular size={size} />
}
