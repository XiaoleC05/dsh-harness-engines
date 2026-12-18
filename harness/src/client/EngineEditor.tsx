import { useState, type FormEvent } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS, HarnessKey } from './locales.ts'
import type { EnginePreferences, EngineView, ModelRow } from '../preferences.ts'
import { formatTokenCount, NATIVE_ENGINE_ID } from './route.ts'
import css from './EnginePanel.module.css'
import { Tooltip } from './Tooltip.tsx'

type EditorProps = PropsLocale<typeof NS> & {
  engine: EngineView
  models: readonly ModelRow[]
  writable: boolean
  pending: boolean
  blocked?: boolean
  onEdit(dirty: boolean): void
  onSave(value: EnginePreferences): Promise<boolean>
}

function key(row: ModelRow) { return JSON.stringify([row.provider, row.id]) }
function matches(row: ModelRow, route: { provider: string; model: string } | null | undefined) {
  return row.provider === route?.provider && row.id === route.model
}

export function EngineEditor({ engine, models, writable, pending, blocked = false, onEdit, onSave, t }: EditorProps) {
  const native = engine.id === NATIVE_ENGINE_ID
  const settings = engine.preferences
  const rows = new Map(models.map(row => [key(row), row]))
  for (const row of settings.models) rows.set(key(row), row)
  const list = Array.from(rows.values())
  const initial = list.find(row => matches(row, settings.preferred))
  const initialKey = initial ? key(initial) : ''
  const initialIdle = settings.idleTimeoutMs ? String(settings.idleTimeoutMs / 60000) : ''
  const [preferred, setPreferred] = useState(initialKey)
  const [idle, setIdle] = useState(initialIdle)
  const [edit, setEdit] = useState<ModelRow | 'add'>()
  const [invalid, setInvalid] = useState<HarnessKey>()
  const dirty = preferred !== initialKey || idle !== initialIdle
  const change = (model: string, minutes: string) => {
    setPreferred(model)
    setIdle(minutes)
    onEdit(model !== initialKey || minutes !== initialIdle)
  }
  const editRow = (row?: ModelRow | 'add') => {
    setEdit(row)
    setInvalid(undefined)
    onEdit(row !== undefined)
  }
  const saveEngine = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (blocked) return
    const chosen = rows.get(preferred)
    void onSave({
      id: engine.id, models: settings.models,
      ...settings.fallback && { fallback: settings.fallback },
      ...settings.switchName && { switchName: settings.switchName },
      ...chosen && { preferred: { provider: chosen.provider, model: chosen.id } },
      ...idle && { idleTimeoutMs: Math.round(Number(idle) * 60_000) },
    })
  }
  const saveModel = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (blocked) return
    const fields = new FormData(event.currentTarget)
    const field = (name: string) => String(fields.get(name) ?? '').trim()
    const id = field('modelId')
    const efforts = [...new Set(field('efforts').split(/[,，\s]+/u).filter(Boolean))]
    const defaultEffort = field('effort')
    const limit = field('window')
    if (!id || (defaultEffort && !efforts.includes(defaultEffort)) ||
      (limit && (!Number.isSafeInteger(Number(limit)) || Number(limit) < 1))) {
      setInvalid('settings.invalid')
      return
    }
    const row: ModelRow = {
      id, provider: field('provider'), name: field('displayName') || id, efforts,
      inputModalities: fields.has('image') ? ['text', 'image'] : ['text'],
      ...limit && { contextWindow: Number(limit) },
      ...defaultEffort && { defaultEffort },
    }
    if (edit === 'add' && rows.has(key(row))) {
      setInvalid('settings.duplicate')
      return
    }
    setInvalid(undefined)
    void onSave({ ...settings, models: [...settings.models.filter(m => key(m) !== key(row)), row] })
      .then(saved => { if (saved) setEdit(undefined) })
  }
  const remove = (row: ModelRow, original: boolean) => {
    if (blocked) return
    const { preferred: choice, ...rest } = settings
    void onSave({
      ...rest, ...choice && (original || !matches(row, choice)) && { preferred: choice },
      models: settings.models.filter(m => key(m) !== key(row)),
    })
  }
  const form = (row?: ModelRow) => {
    const original = row && models.some(m => key(m) === key(row))
    const override = row && settings.models.some(m => key(m) === key(row))
    return (
      <form className={css.editor} onSubmit={saveModel}>
        <fieldset className={css.fields} disabled={blocked || pending}>
          <label>{t('settings.provider')}
            <select name="provider" defaultValue={row?.provider ?? engine.provider}>
              {(row ? [row.provider] : engine.providers ?? [engine.provider]).map(p => <option key={p}>{p}</option>)}
            </select>
          </label>
          <label>{t('settings.modelId')}
            <input name="modelId" required maxLength={256} readOnly={!!row} defaultValue={row?.id} autoFocus={!row} />
          </label>
          <label>{t('settings.name')}
            <input name="displayName" maxLength={256} defaultValue={row?.name} autoFocus={!!row} />
          </label>
          <label>{t('settings.window')}
            <input name="window" type="number" min="1" step="1" placeholder={t('settings.auto')} defaultValue={row?.contextWindow} />
          </label>
          <label>{t('settings.efforts')}
            <input name="efforts" placeholder="low, medium, high" defaultValue={row?.efforts?.join(', ')} />
          </label>
          <label>{t('settings.effort')}
            <input name="effort" maxLength={256} placeholder={t('settings.auto')} defaultValue={row?.defaultEffort} />
          </label>
          <label className={css.checkbox}>
            <input name="image" type="checkbox" defaultChecked={row?.inputModalities?.includes('image')} />
            {t('settings.image')}
          </label>
        </fieldset>
        {invalid && <p role="alert" className={css.error}>{t(invalid)}</p>}
        <div className={css.actions}>
          {override && <button type="button" className={css.remove}
            disabled={blocked || pending || !writable}
            onClick={() => remove(row, !!original)}>{t(original ? 'settings.reset' : 'settings.remove')}</button>}
          <button type="button" disabled={blocked || pending} onClick={() => editRow()}>{t('settings.cancel')}</button>
          <button className={css.primary} disabled={blocked || pending || !writable}>{t('settings.save')}</button>
        </div>
      </form>
    )
  }
  return (
    <div className={css.editorRoot}>
      <form className={css.defaults} onSubmit={saveEngine}>
        <h3>{engine.name} · {t('settings.engine')}</h3>
        <fieldset className={css.fields} disabled={blocked || !writable || pending || !!edit}>
          <label>{t('settings.default')}
            <select value={preferred} onChange={e => change(e.target.value, idle)}>
              <option value="">{t('settings.follow')}</option>
              {list.map(row => (
                <option key={key(row)} value={key(row)}>
                  {row.provider === engine.provider ? row.name : row.provider + ' / ' + row.name}
                </option>
              ))}
            </select>
          </label>
          {!native && <label>{t('settings.idle')}
            <input type="number" min={1 / 60_000} step="any" max={2_147_483_647 / 60_000} placeholder={String((engine.idleTimeoutMs ?? 0) / 60_000)}
              value={idle} onChange={e => change(preferred, e.target.value)} />
          </label>}
        </fieldset>
        <p className={css.hint}>{t('settings.applies')}</p>
        {dirty && <div className={css.actions}>
          <button type="button" disabled={blocked || pending} onClick={() => change(initialKey, initialIdle)}>{t('settings.cancel')}</button>
          <button className={css.primary} disabled={blocked || pending}>{t('settings.save')}</button>
        </div>}
      </form>
      <section>
        <div className={css.bar}>
          <h3>{t('settings.models')} <span className={css.count}>{list.length}</span></h3>
          {!native && writable && <button type="button" disabled={blocked || pending || !!edit || dirty}
            onClick={() => editRow('add')}>+ {t('settings.add')}</button>}
        </div>
        {edit === 'add' && form()}
        {!list.length && <p className={css.hint}>{t('settings.noModels')}</p>}
        {list.map(row => (
          <div key={key(row)} className={css.model}>
            <div className={css.bar}>
              <div className={css.grow}>
                <strong>{row.name}</strong>
                <span className={css.detail}>{row.provider}/{row.id}</span>
              </div>
              <Tooltip label={row.contextWindow ? t('context.limit', { limit: row.contextWindow.toLocaleString() }) : undefined} side="top" delayMs={250} maxWidth={280}>
                <span className={css.limit}>
                {row.contextWindow ? formatTokenCount(row.contextWindow) : '—'}
                {row.defaultEffort && <span className={css.detail}>{row.defaultEffort}</span>}
                </span>
              </Tooltip>
              {matches(row, settings.preferred) && <span className={css.check}>{t('settings.defaultBadge')}</span>}
              {writable && !native && <button type="button" className={css.quiet} disabled={blocked || pending || dirty || !!edit}
                onClick={() => editRow(row)}>{t('settings.edit')}</button>}
            </div>
            {edit && edit !== 'add' && key(row) === key(edit) && form(row)}
          </div>
        ))}
      </section>
    </div>
  )
}
