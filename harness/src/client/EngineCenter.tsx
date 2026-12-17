/** Plugins-page tab: information and explicit diagnostics for the eleven engine catalog entries. */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { CheckRow, EngineActions } from '../preferences.ts'
import { formatClock } from './console-state.ts'
import type { HarnessKey, NS } from './locales.ts'
import css from './EngineCenter.module.css'
import {
  asEngineProbeReceipt, probeEngineOptions, probeSessionOptions,
  type EngineProbeReceipt, type ProbeEngineOption, type ProbeModelOption, type ProbeSessionOption,
} from './engine-center-probe.ts'
import type { ModelCatalogSnapshot } from './route.ts'
import {
  ENGINE_CENTER_CAPABILITIES, ENGINE_CENTER_ENTRIES, ENGINE_CENTER_FEATURES, ENGINE_CENTER_LIMITS,
  ENGINE_CENTER_SCENARIOS, engineCenterCopyKey, findEngineCenterEntry, isEngineCenterDetectable, isEngineCenterRegistered,
  type EngineCenterEntry, type EngineCenterId, type EngineCenterIntegration,
} from './engine-center-data.ts'

export interface EngineCenterInjected {
  /** Existing Harness actions request; only explicit `check` and `probe-receipt` actions use it. */
  readonly request?: NonNullable<EngineActions['request']> | undefined
  /** Public Host panel navigation: open the existing Harness engine/model console. */
  readonly openConfig?: (() => void) | undefined
  /** Public model catalog snapshot used to offer target engines/models without probing. */
  readonly catalog?: ObservableSnapshot<ModelCatalogSnapshot | null> | undefined
}

export type EngineCenterProps = PropsRuntime<'plugins.tab'> & PropsLocale<typeof NS> & InjectFace<EngineCenterInjected>

export type EngineCenterDetectionStatus = 'unchecked' | 'checking' | 'checked' | 'error' | 'cancelled' | 'missing'

export interface EngineCenterDetection {
  readonly status: EngineCenterDetectionStatus
  readonly row?: CheckRow
  readonly checkedAt?: number
  readonly error?: string
}

const UNCHECKED: EngineCenterDetection = { status: 'unchecked' }

const STATUS_LABEL: Record<EngineCenterDetectionStatus, HarnessKey> = {
  unchecked: 'center.status.unchecked',
  checking: 'center.status.checking',
  checked: 'center.status.checked',
  error: 'center.status.error',
  cancelled: 'center.status.cancelled',
  missing: 'center.status.missing',
}

const INTEGRATION_LABEL: Record<EngineCenterIntegration, HarnessKey> = {
  native: 'center.badge.native',
  integrated: 'center.badge.integrated',
  catalog: 'center.badge.catalog',
}

type EngineProbeNotice =
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'error'; readonly message: string }

interface EngineProbeContext {
  readonly sessionId: string
  readonly sessionLabel: string
  readonly engineId: EngineCenterId
  readonly engineName: string
  readonly targetLabel: string
}

interface EngineProbeAttempt {
  readonly receipt: EngineProbeReceipt
  readonly context: EngineProbeContext
}

interface EngineProbeState {
  readonly pending: boolean
  readonly last?: EngineProbeAttempt
  readonly failed?: EngineProbeAttempt
  readonly notice?: EngineProbeNotice
}

interface EngineProbeForm {
  readonly sessionId?: string | undefined
  readonly engineId?: EngineCenterId | undefined
  readonly targetKey?: string | undefined
}

const EMPTY_PROBE: EngineProbeState = { pending: false }

function errorMessage(reason: unknown): string {
  if (reason instanceof Error && reason.message !== '') return reason.message
  if (typeof reason === 'string' && reason !== '') return reason
  return 'unknown'
}

function asCheckRow(value: unknown): CheckRow | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const text = (key: string): string | undefined => {
    const field: unknown = Reflect.get(value, key)
    return typeof field === 'string' ? field : undefined
  }
  const name = text('name')
  const installed = text('installed')
  const auth = text('auth')
  const network = text('network')
  const models = text('models')
  if (name === undefined || installed === undefined || auth === undefined || network === undefined || models === undefined) return undefined
  return { name, installed, auth, network, models }
}

function findCheckRow(entry: EngineCenterEntry, result: readonly unknown[]): CheckRow | undefined {
  if (entry.checkName === undefined) return undefined
  for (const candidate of result) {
    const row = asCheckRow(candidate)
    if (row?.name === entry.checkName) return row
  }
  return undefined
}

function DetectionResult({ detection, t }: { readonly detection: EngineCenterDetection; readonly t: EngineCenterProps['t'] }): ReactNode {
  const time = detection.checkedAt === undefined ? null : (
    <p className={css.footnote} data-checked-at={detection.checkedAt}>{t('center.detect.checkedAt', { time: formatClock(detection.checkedAt) })}</p>
  )
  if (detection.status === 'unchecked') return <p className={css.footnote}>{t('center.detect.notRun')}</p>
  if (detection.status === 'checking') {
    return <p className={css.footnote} role="status" aria-busy="true">{t('center.detect.checking')}</p>
  }
  if (detection.status === 'checked') {
    const row = detection.row
    if (row === undefined) return null
    const fields = [
      ['installed', t('console.health.field.installed'), row.installed],
      ['auth', t('console.health.field.auth'), row.auth],
      ['network', t('console.health.field.network'), row.network],
      ['models', t('console.health.field.models'), row.models],
    ] as const
    return (
      <>
        <dl className={css.checkList}>
          {fields.map(([field, label, value]) => (
            <div key={field} className={css.checkRow} data-check-row={field}>
              <dt>{label}</dt><dd>{value}</dd>
            </div>
          ))}
        </dl>
        {time}
      </>
    )
  }
  if (detection.status === 'error') {
    return (
      <>
        <p className={css.error} role="alert">{t('center.detect.error', { message: detection.error ?? 'unknown' })}</p>
        {time}
      </>
    )
  }
  if (detection.status === 'cancelled') {
    return (
      <>
        <p className={css.footnote} role="status">{t('center.detect.cancelled')}</p>
        {time}
      </>
    )
  }
  return (
    <>
      <p className={css.footnote} role="status">{t('center.detect.missing')}</p>
      {time}
    </>
  )
}

function InstallGuidance({ entry, t }: { readonly entry: EngineCenterEntry; readonly t: EngineCenterProps['t'] }): ReactNode {
  const install = entry.install
  if (install.kind === 'builtin') return <p>{t('center.action.installBuiltin')}</p>
  if (install.kind === 'command') {
    return (
      <>
        <p>{t('center.action.installSafety')}</p>
        <p>{t('center.action.installCommand')}</p>
        <ul className={css.commandList}>
          {install.commands.map(command => <li key={command}><code>{command}</code></li>)}
        </ul>
        <p>{t('center.action.installNext')}</p>
      </>
    )
  }
  if (install.kind === 'manual') {
    return (
      <>
        <p>{t('center.action.installManual')}</p>
        <p>{t('center.action.installNext')}</p>
      </>
    )
  }
  return <p>{t('center.action.installUnavailable')}</p>
}

interface EngineCenterProbeCardProps {
  readonly entry: EngineCenterEntry
  readonly requestAvailable: boolean
  readonly sessions: readonly ProbeSessionOption[]
  readonly targets: readonly ProbeEngineOption[]
  readonly form: EngineProbeForm
  readonly state: EngineProbeState
  readonly onFormChange: (patch: Partial<EngineProbeForm>) => void
  readonly onSubmit: (sessionId: string, engine: ProbeEngineOption, target: ProbeModelOption) => void
  readonly onCancel: () => void
  readonly t: EngineCenterProps['t']
}

function EngineProbeCard({ entry, requestAvailable, sessions, targets, form, state, onFormChange, onSubmit, onCancel, t }: EngineCenterProbeCardProps): ReactNode {
  if (!isEngineCenterRegistered(entry)) {
    return (
      <article className={css.actionCard} data-action="test">
        <h4>{t('center.action.test')}</h4>
        <p id="harness-engine-center-test-reason">{t('center.action.testCatalog')}</p>
        <button type="button" className={css.button} disabled
          aria-describedby="harness-engine-center-test-reason">{t('center.action.test')}</button>
      </article>
    )
  }
  if (!requestAvailable) {
    return (
      <article className={css.actionCard} data-action="test">
        <h4>{t('center.action.test')}</h4>
        <p id="harness-engine-center-test-reason">{t('center.action.testUnsupported')}</p>
        <button type="button" className={css.button} disabled
          aria-describedby="harness-engine-center-test-reason">{t('center.action.test')}</button>
      </article>
    )
  }
  const selectedEngine = targets.find(option => option.id === (form.engineId ?? entry.id))
    ?? targets.find(option => option.id === entry.id) ?? targets[0]
  const modelOptions = selectedEngine?.models ?? []
  const selectedModel = modelOptions.find(option => option.key === form.targetKey)
    ?? modelOptions.find(option => option.key === selectedEngine?.defaultKey) ?? modelOptions[0]
  const sessionId = form.sessionId ?? ''
  const sessionAvailable = sessionId !== '' && sessions.some(option => option.id === sessionId)
  const reason: HarnessKey | undefined = sessions.length === 0 ? 'center.probe.noSessions'
    : sessionId === '' ? 'center.probe.needSession'
      : !sessionAvailable ? 'center.probe.sessionUnavailable'
        : selectedModel === undefined ? 'center.probe.noTarget' : undefined
  const canSubmit = reason === undefined && !state.pending && selectedEngine !== undefined && selectedModel !== undefined
  const last = state.last
  const upstream = last === undefined ? '' : last.receipt.upstreamConfirmed
    ? t('center.probe.upstreamConfirmed')
    : last.receipt.completed ? t('center.probe.upstreamUnconfirmed') : t('center.probe.upstreamUnverified')
  return (
    <article className={css.actionCard} data-action="test">
      <h4>{t('center.action.test')}</h4>
      <p id="harness-engine-center-test-reason">{t(reason ?? 'center.action.testHint')}</p>
      <form className={css.probeForm} onSubmit={event => {
        event.preventDefault()
        if (!canSubmit || selectedEngine === undefined || selectedModel === undefined) return
        onSubmit(sessionId, selectedEngine, selectedModel)
      }}>
        <label>{t('center.probe.session')}
          <select aria-label={t('center.probe.session')} value={sessionId} disabled={state.pending}
            onChange={event => { onFormChange({ sessionId: event.target.value }) }}>
            <option value="">{sessions.length === 0 ? t('center.probe.noSessions') : t('center.probe.sessionPlaceholder')}</option>
            {sessions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
        </label>
        <label>{t('center.probe.engine')}
          <select aria-label={t('center.probe.engine')} value={selectedEngine?.id ?? entry.id} disabled={state.pending}
            onChange={event => { onFormChange({ engineId: event.target.value as EngineCenterId, targetKey: undefined }) }}>
            {targets.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
          </select>
        </label>
        <label>{t('center.probe.target')}
          <select aria-label={t('center.probe.target')} value={selectedModel?.key ?? ''}
            disabled={state.pending || modelOptions.length === 0}
            onChange={event => { onFormChange({ targetKey: event.target.value }) }}>
            <option value="">{modelOptions.length === 0 ? t('center.probe.noTarget') : t('center.probe.targetPlaceholder')}</option>
            {modelOptions.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
          </select>
        </label>
        <div className={css.probeControls}>
          <button type="submit" className={css.button} disabled={!canSubmit}
            aria-describedby="harness-engine-center-test-reason">
            {state.pending ? t('center.probe.running') : t('center.action.test')}
          </button>
          {state.pending ? <button type="button" className={css.button} onClick={onCancel}>{t('center.probe.cancel')}</button> : null}
        </div>
      </form>
      <p className={css.footnote}>{t('center.action.testStates')}</p>
      {state.notice === undefined ? null : state.notice.kind === 'cancelled' ? (
        <p className={css.footnote} role="status">{t('center.probe.cancelled')}</p>
      ) : state.notice.kind === 'failed' ? (
        <p className={css.error} role="alert">{state.notice.message}</p>
      ) : (
        <p className={css.error} role="alert">{t('center.probe.error', { message: state.notice.message })}</p>
      )}
      {state.failed === undefined ? null : (
        <section className={css.probeResult} data-probe-result="attempt" aria-label={t('center.probe.attempt')}>
          <h5>{t('center.probe.attempt')}</h5>
          <dl className={css.checkList}>
            <div className={css.checkRow} data-probe-attempt="accepted">
              <dt>{t('center.probe.accepted')}</dt><dd>{t(state.failed.receipt.accepted ? 'center.probe.yes' : 'center.probe.no')}</dd>
            </div>
            <div className={css.checkRow} data-probe-attempt="completed">
              <dt>{t('center.probe.completed')}</dt><dd>{t(state.failed.receipt.completed ? 'center.probe.yes' : 'center.probe.no')}</dd>
            </div>
            <div className={css.checkRow} data-probe-attempt="upstream">
              <dt>{t('center.probe.upstream')}</dt><dd>{state.failed.receipt.upstreamConfirmed
                ? t('center.probe.upstreamConfirmed') : t('center.probe.upstreamUnverified')}</dd>
            </div>
          </dl>
        </section>
      )}
      {last === undefined ? null : (
        <section className={css.probeResult} data-probe-result="last" aria-label={t('center.probe.last')}>
          <h5>{t('center.probe.last')}</h5>
          <p className={css.footnote} data-probe-context>
            {t('center.probe.context', { session: last.context.sessionLabel, engine: last.context.engineName, target: last.context.targetLabel })}
          </p>
          <dl className={css.checkList}>
            <div className={css.checkRow} data-probe-stage="accepted">
              <dt>{t('center.probe.accepted')}</dt><dd>{t(last.receipt.accepted ? 'center.probe.yes' : 'center.probe.no')}</dd>
            </div>
            <div className={css.checkRow} data-probe-stage="completed">
              <dt>{t('center.probe.completed')}</dt><dd>{t(last.receipt.completed ? 'center.probe.yes' : 'center.probe.no')}</dd>
            </div>
            <div className={css.checkRow} data-probe-stage="upstream">
              <dt>{t('center.probe.upstream')}</dt><dd>{upstream}</dd>
            </div>
          </dl>
          <p>{last.receipt.message}</p>
        </section>
      )}
    </article>
  )
}

function EngineCenterActions({ entry, detection, requestAvailable, onCheck, onCancel, onConfigure, probe, t }: {
  readonly entry: EngineCenterEntry
  readonly detection: EngineCenterDetection
  readonly requestAvailable: boolean
  readonly onCheck: () => void
  readonly onCancel: () => void
  readonly onConfigure?: (() => void) | undefined
  readonly probe: EngineCenterProbeCardProps
  readonly t: EngineCenterProps['t']
}): ReactNode {
  const [installOpen, setInstallOpen] = useState(false)
  const detectable = isEngineCenterDetectable(entry)
  const configureAction = isEngineCenterRegistered(entry) ? onConfigure : undefined
  const detectionHint = !detectable
    ? 'center.detect.catalog'
    : requestAvailable ? 'center.action.detectHint' : 'center.detect.unsupported'
  const configureHint = !isEngineCenterRegistered(entry)
    ? 'center.action.configureCatalog'
    : configureAction === undefined ? 'center.action.configureUnsupported' : 'center.action.configureHint'
  return (
    <section className={css.actions} aria-labelledby="harness-engine-center-actions">
      <h3 id="harness-engine-center-actions">{t('center.section.actions')}</h3>
      <p className={css.note}>{t('center.actions.note')}</p>
      <div className={css.actionGrid}>
        <article className={css.actionCard} data-action="browse">
          <h4>{t('center.action.browse')}</h4>
          <p>{t('center.action.browseHint')}</p>
          <span className={css.availableTag}>{t('center.action.available')}</span>
        </article>
        <article className={css.actionCard} data-action="install">
          <h4>{t('center.action.install')}</h4>
          <p>{t('center.action.installHint')}</p>
          <button
            type="button" className={css.button} aria-expanded={installOpen}
            aria-controls="harness-engine-center-install-guidance"
            onClick={() => { setInstallOpen(open => !open) }}
          >
            {installOpen ? t('center.action.installClose') : t('center.action.installOpen')}
          </button>
          {installOpen ? (
            <div id="harness-engine-center-install-guidance" className={css.installPanel} data-install-guidance="open">
              <InstallGuidance entry={entry} t={t} />
            </div>
          ) : null}
        </article>
        <article className={css.actionCard} data-action="configure">
          <h4>{t('center.action.configure')}</h4>
          <p id="harness-engine-center-configure-reason">{t(configureHint)}</p>
          {configureAction === undefined ? (
            <button type="button" className={css.button} disabled
              aria-describedby="harness-engine-center-configure-reason">{t('center.action.configure')}</button>
          ) : (
            <button type="button" className={css.button} onClick={configureAction}>{t('center.action.configure')}</button>
          )}
        </article>
        <article className={css.actionCard} data-action="detect">
          <h4>{t('center.action.detect')}</h4>
          <p id="harness-engine-center-detect-reason">{t(detectionHint)}</p>
          {detectable && requestAvailable ? (
            detection.status === 'checking' ? (
              <button type="button" className={css.button} onClick={onCancel}>{t('center.detect.cancel')}</button>
            ) : (
              <button type="button" className={css.button} onClick={onCheck}>{t('center.action.detect')}</button>
            )
          ) : (
            <button type="button" className={css.button} disabled
              aria-describedby="harness-engine-center-detect-reason">{t('center.action.detect')}</button>
          )}
          {detectable && requestAvailable ? <DetectionResult detection={detection} t={t} /> : null}
        </article>
        <EngineProbeCard {...probe} />
      </div>
    </section>
  )
}

function EngineCenterDetail({ entry, closePage, detection, requestAvailable, onCheck, onCancel, onConfigure, probe, t }: {
  readonly entry: EngineCenterEntry
  readonly closePage: () => void
  readonly detection: EngineCenterDetection
  readonly requestAvailable: boolean
  readonly onCheck: () => void
  readonly onCancel: () => void
  readonly onConfigure?: (() => void) | undefined
  readonly probe: EngineCenterProbeCardProps
  readonly t: EngineCenterProps['t']
}): ReactNode {
  return (
    <article className={css.page} data-engine-center="detail" data-engine-id={entry.id}>
      <button type="button" className={`${css.button} ${css.backButton}`} onClick={closePage}>{t('center.back')}</button>
      <header className={css.header}>
        <div className={css.titleRow}>
          <h2>{entry.name}</h2>
          <span className={css.badge} data-integration={entry.integration}>{t(INTEGRATION_LABEL[entry.integration])}</span>
          <span className={css.status} data-status={detection.status}>{t('center.statusLabel')}: {t(STATUS_LABEL[detection.status])}</span>
        </div>
        <p className={css.lead}>{t(engineCenterCopyKey(entry.id, 'summary'))}</p>
        <p className={css.note}>{t('center.detailNote')}</p>
      </header>
      <section className={css.section} aria-labelledby="harness-engine-center-intro">
        <h3 id="harness-engine-center-intro">{t('center.section.intro')}</h3>
        <p>{t(engineCenterCopyKey(entry.id, 'intro'))}</p>
      </section>
      <div className={css.columns}>
        <section className={css.section} aria-labelledby="harness-engine-center-features">
          <h3 id="harness-engine-center-features">{t('center.section.features')}</h3>
          <ul className={css.bullets}>
            {ENGINE_CENTER_FEATURES.map(index => <li key={index}>{t(engineCenterCopyKey(entry.id, `feature.${index}`))}</li>)}
          </ul>
        </section>
        <section className={css.section} aria-labelledby="harness-engine-center-scenarios">
          <h3 id="harness-engine-center-scenarios">{t('center.section.scenarios')}</h3>
          <ul className={css.bullets}>
            {ENGINE_CENTER_SCENARIOS.map(index => <li key={index}>{t(engineCenterCopyKey(entry.id, `scenario.${index}`))}</li>)}
          </ul>
        </section>
      </div>
      <div className={css.columns}>
        <section className={css.section} aria-labelledby="harness-engine-center-capabilities">
          <h3 id="harness-engine-center-capabilities">{t('center.section.capabilities')}</h3>
          <ul className={css.bullets}>
            {ENGINE_CENTER_CAPABILITIES.map(index => <li key={index}>{t(engineCenterCopyKey(entry.id, `capability.${index}`))}</li>)}
          </ul>
        </section>
        <section className={css.section} aria-labelledby="harness-engine-center-limits">
          <h3 id="harness-engine-center-limits">{t('center.section.limits')}</h3>
          <ul className={css.bullets}>
            {ENGINE_CENTER_LIMITS.map(index => <li key={index}>{t(engineCenterCopyKey(entry.id, `limit.${index}`))}</li>)}
          </ul>
        </section>
      </div>
      <EngineCenterActions
        entry={entry} detection={detection} requestAvailable={requestAvailable}
        onCheck={onCheck} onCancel={onCancel} onConfigure={onConfigure} probe={probe} t={t}
      />
    </article>
  )
}

/** Render the engine list or one engine detail page from the public plugins.tab owner props. */
export function EngineCenter({ page, openPage, closePage, request, openConfig, catalog, useSessions, t }: EngineCenterProps): ReactNode {
  const [detections, setDetections] = useState<Partial<Record<EngineCenterId, EngineCenterDetection>>>({})
  const [probeForms, setProbeForms] = useState<Partial<Record<EngineCenterId, EngineProbeForm>>>({})
  const [probes, setProbes] = useState<Partial<Record<EngineCenterId, EngineProbeState>>>({})
  const controllers = useRef(new Map<EngineCenterId, AbortController>())
  const probeControllers = useRef(new Map<EngineCenterId, AbortController>())
  const mounted = useRef(true)
  const catalogSnapshot = useSyncExternalStore(
    useCallback((listener: () => void) => catalog?.subscribe(listener) ?? (() => {}), [catalog]),
    useCallback(() => catalog?.getSnapshot() ?? null, [catalog]),
  )
  const sessionList = useSessions(state => state)
  const sessionOptions = probeSessionOptions(sessionList)
  const probeTargets = probeEngineOptions(catalogSnapshot)
  useEffect(() => {
    mounted.current = true
    const active = controllers.current
    const activeProbes = probeControllers.current
    return () => {
      mounted.current = false
      for (const controller of active.values()) controller.abort()
      active.clear()
      for (const controller of activeProbes.values()) controller.abort()
      activeProbes.clear()
    }
  }, [])
  const detectionOf = (id: EngineCenterId): EngineCenterDetection => detections[id] ?? UNCHECKED
  const putDetection = (id: EngineCenterId, detection: EngineCenterDetection): void => {
    setDetections(previous => ({ ...previous, [id]: detection }))
  }
  const runCheck = async (entry: EngineCenterEntry): Promise<void> => {
    if (request === undefined || !isEngineCenterDetectable(entry) || controllers.current.has(entry.id)) return
    const controller = new AbortController()
    controllers.current.set(entry.id, controller)
    putDetection(entry.id, { status: 'checking' })
    try {
      const result = await request('check', undefined, controller.signal)
      if (!mounted.current || controllers.current.get(entry.id) !== controller) return
      controller.signal.throwIfAborted()
      if (!Array.isArray(result)) throw new Error('invalid')
      const checkedAt = Date.now()
      const row = findCheckRow(entry, result)
      putDetection(entry.id, row === undefined ? { status: 'missing', checkedAt } : { status: 'checked', row, checkedAt })
    } catch (reason) {
      if (!mounted.current || controllers.current.get(entry.id) !== controller) return
      controllers.current.delete(entry.id)
      putDetection(entry.id, controller.signal.aborted
        ? { status: 'cancelled', checkedAt: Date.now() }
        : { status: 'error', error: errorMessage(reason), checkedAt: Date.now() })
    } finally {
      if (controllers.current.get(entry.id) === controller) controllers.current.delete(entry.id)
    }
  }
  const cancelCheck = (entry: EngineCenterEntry): void => {
    const controller = controllers.current.get(entry.id)
    if (controller === undefined) return
    controllers.current.delete(entry.id)
    controller.abort()
    putDetection(entry.id, { status: 'cancelled', checkedAt: Date.now() })
  }
  const updateProbe = (id: EngineCenterId, update: (previous: EngineProbeState) => EngineProbeState): void => {
    setProbes(previous => ({ ...previous, [id]: update(previous[id] ?? EMPTY_PROBE) }))
  }
  const runProbe = async (
    entry: EngineCenterEntry, sessionId: string, engine: ProbeEngineOption, target: ProbeModelOption,
  ): Promise<void> => {
    if (request === undefined || !isEngineCenterRegistered(entry) || probeControllers.current.has(entry.id)) return
    const controller = new AbortController()
    probeControllers.current.set(entry.id, controller)
    updateProbe(entry.id, previous => previous.last === undefined ? { pending: true } : { pending: true, last: previous.last })
    try {
      const value = await request('probe-receipt', { sessionId, provider: target.provider, model: target.model }, controller.signal)
      if (!mounted.current || probeControllers.current.get(entry.id) !== controller) return
      controller.signal.throwIfAborted()
      const receipt = asEngineProbeReceipt(value)
      if (receipt === undefined) throw new Error('invalid-receipt')
      const sessionLabel = sessionOptions.find(option => option.id === sessionId)?.label ?? sessionId
      const context: EngineProbeContext = {
        sessionId, sessionLabel, engineId: engine.id, engineName: engine.name, targetLabel: target.label,
      }
      if (!receipt.completed) {
        updateProbe(entry.id, previous => previous.last === undefined
          ? { pending: false, failed: { receipt, context }, notice: { kind: 'failed', message: receipt.message } }
          : { pending: false, last: previous.last, failed: { receipt, context }, notice: { kind: 'failed', message: receipt.message } })
        return
      }
      updateProbe(entry.id, () => ({ pending: false, last: { receipt, context } }))
    } catch (reason) {
      if (!mounted.current || probeControllers.current.get(entry.id) !== controller) return
      if (controller.signal.aborted) {
        updateProbe(entry.id, previous => previous.last === undefined
          ? { pending: false, notice: { kind: 'cancelled' } }
          : { pending: false, last: previous.last, notice: { kind: 'cancelled' } })
      } else {
        const message = errorMessage(reason)
        updateProbe(entry.id, previous => previous.last === undefined
          ? { pending: false, notice: { kind: 'error', message } }
          : { pending: false, last: previous.last, notice: { kind: 'error', message } })
      }
    } finally {
      if (probeControllers.current.get(entry.id) === controller) probeControllers.current.delete(entry.id)
    }
  }
  const cancelProbe = (entry: EngineCenterEntry): void => {
    const controller = probeControllers.current.get(entry.id)
    if (controller === undefined) return
    probeControllers.current.delete(entry.id)
    controller.abort()
    updateProbe(entry.id, previous => previous.last === undefined
      ? { pending: false, notice: { kind: 'cancelled' } }
      : { pending: false, last: previous.last, notice: { kind: 'cancelled' } })
  }
  const selected = page === undefined ? undefined : findEngineCenterEntry(page)
  if (selected !== undefined) {
    const openConfigAction = openConfig
    const configure = isEngineCenterRegistered(selected) && openConfigAction !== undefined
      ? (): void => { closePage(); openConfigAction() }
      : undefined
    const form = probeForms[selected.id] ?? {}
    const probe = {
      entry: selected,
      requestAvailable: request !== undefined,
      sessions: sessionOptions,
      targets: probeTargets,
      form,
      state: probes[selected.id] ?? EMPTY_PROBE,
      onFormChange: (patch: Partial<EngineProbeForm>): void => {
        setProbeForms(previous => ({ ...previous, [selected.id]: { ...previous[selected.id], ...patch } }))
      },
      onSubmit: (sessionId: string, engine: ProbeEngineOption, target: ProbeModelOption): void => {
        void runProbe(selected, sessionId, engine, target)
      },
      onCancel: (): void => { cancelProbe(selected) },
      t,
    } satisfies EngineCenterProbeCardProps
    return (
      <EngineCenterDetail
        entry={selected} closePage={closePage} detection={detectionOf(selected.id)}
        requestAvailable={request !== undefined}
        onCheck={() => { void runCheck(selected) }}
        onCancel={() => { cancelCheck(selected) }}
        onConfigure={configure}
        probe={probe}
        t={t}
      />
    )
  }
  return (
    <div className={css.page} data-engine-center="list">
      <header className={css.header}>
        <div className={css.titleRow}>
          <h2>{t('center.title')}</h2>
          <span className={css.count}>{t('center.count', { n: ENGINE_CENTER_ENTRIES.length })}</span>
        </div>
        <p className={css.lead}>{t('center.subtitle')}</p>
        <div className={css.statusRow}>
          <span>{t('center.listHint')}</span>
        </div>
      </header>
      <ul className={css.grid} aria-label={t('center.listAria')}>
        {ENGINE_CENTER_ENTRIES.map(entry => {
          const detection = detectionOf(entry.id)
          return (
            <li key={entry.id}>
              <button type="button" className={css.card} data-engine-id={entry.id}
                aria-label={t('center.openAria', { name: entry.name })} onClick={() => { openPage(entry.id) }}>
                <span className={css.cardHead}>
                  <span className={css.engineName}>{entry.name}</span>
                  <span className={css.badge} data-integration={entry.integration}>{t(INTEGRATION_LABEL[entry.integration])}</span>
                </span>
                <span className={css.cardSummary}>{t(engineCenterCopyKey(entry.id, 'summary'))}</span>
                <span className={css.cardMeta}>
                  <span className={css.status} data-status={detection.status}>{t(STATUS_LABEL[detection.status])}</span>
                  <span className={css.openLink}>{t('center.open')}</span>
                </span>
              </button>
            </li>
          )
        })}
      </ul>
      <p className={css.footnote}>{t('center.listFootnote')}</p>
    </div>
  )
}

export default EngineCenter
