/** Defaults editor for newly created ordinary Sessions. */
import { useMemo, useState, type FormEvent } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { EngineView, ModelRow, NewSessionDefaults } from '../preferences.ts'
import { NATIVE_ENGINE_ID } from './route.ts'
import type { NS } from './locales.ts'
import css from './EnginePanel.module.css'

type CollaborationChoice = '' | 'on' | 'off'

type Props = PropsLocale<typeof NS> & {
  defaults: NewSessionDefaults
  engines: readonly EngineView[]
  nativeModels: readonly ModelRow[]
  writable: boolean
  pending: boolean
  blocked?: boolean
  onEdit(dirty: boolean): void
  onSave(value: NewSessionDefaults): Promise<boolean>
}

function modelKey(row: { readonly provider: string; readonly id: string }): string {
  return JSON.stringify([row.provider, row.id])
}

function providersOf(engine: EngineView, nativeModels: readonly ModelRow[]): readonly string[] {
  if (engine.id === NATIVE_ENGINE_ID) return [...new Set(nativeModels.map(row => row.provider))]
  return engine.providers ?? (engine.provider ? [engine.provider] : [])
}

function modelsOf(engine: EngineView | undefined, nativeModels: readonly ModelRow[]): readonly ModelRow[] {
  if (engine === undefined) return []
  const rows = new Map<string, ModelRow>()
  const source = engine.id === NATIVE_ENGINE_ID
    ? nativeModels
    : [...engine.models, ...engine.preferences.models]
  for (const row of source) rows.set(modelKey(row), row)
  return [...rows.values()]
}

/** Match a saved provider even while its native catalog has not arrived yet. */
function engineForProvider(provider: string, engines: readonly EngineView[], nativeModels: readonly ModelRow[]): string {
  if (provider === '') return ''
  const external = engines.find(engine => engine.id !== NATIVE_ENGINE_ID
    && providersOf(engine, nativeModels).includes(provider))
  if (external !== undefined) return external.id
  return engines.find(engine => engine.id === NATIVE_ENGINE_ID)?.id ?? ''
}

/** Edit, validate at the host, and persist the defaults applied to a new Session. */
export function SessionDefaultsEditor({
  defaults, engines, nativeModels, writable, pending, blocked = false, onEdit, onSave, t,
}: Props) {
  const [initial] = useState(() => {
    const selection = defaults.selection
    const engine = selection === undefined
      ? ''
      : engineForProvider(selection.provider, engines, nativeModels)
    return {
      engine,
      model: selection === undefined ? '' : modelKey({ provider: selection.provider, id: selection.model }),
      effort: selection?.reasoningEffort ?? '',
      collaboration: (defaults.collaboration === undefined ? '' : defaults.collaboration ? 'on' : 'off') as CollaborationChoice,
    }
  })
  const [engineId, setEngineId] = useState(initial.engine)
  const [model, setModel] = useState(initial.model)
  const [effort, setEffort] = useState(initial.effort)
  const [collaboration, setCollaboration] = useState<CollaborationChoice>(initial.collaboration)
  const currentEngine = engines.find(entry => entry.id === engineId)
  const modelOptions = useMemo(() => modelsOf(currentEngine, nativeModels), [currentEngine, nativeModels])
  const selectedModel = modelOptions.find(row => modelKey(row) === model)
  const efforts = selectedModel?.efforts ?? []
  const unresolved = model !== '' && selectedModel === undefined
  const preservingInitial = engineId === initial.engine && model === initial.model && defaults.selection !== undefined
  const dirty = engineId !== initial.engine || model !== initial.model
    || effort !== initial.effort || collaboration !== initial.collaboration
  const disabled = blocked || !writable || pending

  const edit = (next: Partial<{ engineId: string; model: string; effort: string; collaboration: CollaborationChoice }>) => {
    const value = { engineId, model, effort, collaboration, ...next }
    setEngineId(value.engineId)
    setModel(value.model)
    setEffort(value.effort)
    setCollaboration(value.collaboration)
    onEdit(value.engineId !== initial.engine || value.model !== initial.model
      || value.effort !== initial.effort || value.collaboration !== initial.collaboration)
  }

  const chooseEngine = (id: string): void => {
    const engine = engines.find(entry => entry.id === id)
    const rows = modelsOf(engine, nativeModels)
    const preferred = engine?.preferences.preferred
    const selected = (preferred === undefined ? undefined : rows.find(row =>
      row.provider === preferred.provider && row.id === preferred.model))
      ?? rows.find(row => row.provider === engine?.provider && row.id === engine.model)
      ?? rows[0]
    edit({ engineId: id, model: selected === undefined ? '' : modelKey(selected), effort: '' })
  }

  const chooseModel = (next: string): void => { edit({ model: next, effort: '' }) }

  const save = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (disabled || !dirty || (engineId !== '' && selectedModel === undefined && !preservingInitial)) return
    const selection = selectedModel !== undefined ? {
      provider: selectedModel.provider,
      model: selectedModel.id,
      ...effort === '' ? {} : { reasoningEffort: effort },
    } : preservingInitial ? defaults.selection : undefined
    void onSave({
      ...selection === undefined ? {} : { selection },
      ...collaboration === '' ? {} : { collaboration: collaboration === 'on' },
    })
  }

  return (
    <div className={css.editorRoot}>
      <div>
        <h3 id="console-defaults-title">{t('console.defaults.title')}</h3>
        <p className={css.hint}>{t('console.defaults.subtitle')}</p>
      </div>
      <form className={css.defaults} onSubmit={save}>
        <fieldset className={css.fields} disabled={disabled}>
          <label>{t('console.defaults.engine')}
            <select value={engineId} onChange={event => { chooseEngine(event.target.value) }}>
              <option value="">{t('console.defaults.follow')}</option>
              {engines.map(engine => <option key={engine.id} value={engine.id}>{engine.name}</option>)}
            </select>
          </label>
          <label>{t('console.defaults.model')}
            <select value={model} disabled={engineId === '' || modelOptions.length === 0}
              onChange={event => { chooseModel(event.target.value) }}>
              {unresolved && <option value={model}>{t('console.defaults.unavailableModel')}</option>}
              {modelOptions.length === 0 && !unresolved && <option value="">{t('console.defaults.noModels')}</option>}
              {modelOptions.map(row => <option key={modelKey(row)} value={modelKey(row)}>
                {row.provider === currentEngine?.provider ? row.name : row.provider + ' / ' + row.name}
              </option>)}
            </select>
          </label>
          <label>{t('console.defaults.effort')}
            <select value={effort} disabled={!selectedModel || efforts.length === 0}
              onChange={event => { edit({ effort: event.target.value }) }}>
              <option value="">{t('console.defaults.modelDefault')}</option>
              {efforts.map(level => <option key={level} value={level}>{level}</option>)}
            </select>
          </label>
          <label>{t('console.defaults.collaboration')}
            <select value={collaboration} onChange={event => { edit({ collaboration: event.target.value as CollaborationChoice }) }}>
              <option value="">{t('console.defaults.collabUnset')}</option>
              <option value="on">{t('console.defaults.collabOn')}</option>
              <option value="off">{t('console.defaults.collabOff')}</option>
            </select>
          </label>
        </fieldset>
        <div className={css.bar}>
          <p className={css.hint}>{t('console.defaults.hint')}</p>
          {dirty && <div className={css.actions}>
            <button type="button" disabled={pending || blocked}
              onClick={() => { edit({ engineId: initial.engine, model: initial.model, effort: initial.effort, collaboration: initial.collaboration }) }}>
              {t('settings.cancel')}
            </button>
            <button className={css.primary} disabled={disabled || (engineId !== '' && selectedModel === undefined && !preservingInitial)}>
              {t('settings.save')}
            </button>
          </div>}
        </div>
      </form>
    </div>
  )
}
