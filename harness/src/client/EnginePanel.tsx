/** Global engine console: reads aggregate run data, never the open session's projections. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  IconCheckOutlineRegular, IconHubOutlineRegular, IconPlayOutlineRegular,
  IconRefreshOutlineRegular, IconShieldOutlineRegular, IconWarningTriangleOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {
  CheckRow, EngineActions, EngineDocument, EnginePreferences, EngineView, ModelRow, NewSessionDefaults, RunSnapshot, TurnMetrics,
} from '../preferences.ts'
import { activeEngine, contextWindowOf, NATIVE_ENGINE_ID, type ModelCatalogSnapshot } from './route.ts'
import {
  assessCheck, callOutcome, countAvailableModels, formatClock, formatCost, formatCount,
  formatDuration, shortId, summarizeHealth, summarizeMetrics, type CheckFieldKey,
} from './console-state.ts'
import { Operations } from './Operations.tsx'
import { EngineEditor } from './EngineEditor.tsx'
import { SessionDefaultsEditor } from './SessionDefaultsEditor.tsx'
import type { NS, HarnessKey } from './locales.ts'
import type {} from './projections.ts'
import type {} from './panel-slots.ts'
import css from './EnginePanel.module.css'
import ui from './EngineConsole.module.css'
import { Tooltip } from './Tooltip.tsx'

export const PANEL_ID = 'harness-engines' as MainPanelId
const TASKS_INITIAL = 5
const CALLS_PAGE = 6

export interface EnginePanelInjected {
  hooks: { catalog: ObservableSnapshot<ModelCatalogSnapshot | null> }
  actions: EngineActions
}

export type EnginePanelBodyProps = PropsRuntime<'harness.panel'> & PropsLocale<typeof NS> & InjectFace<EnginePanelInjected>
export type EnginePanelFrameProps = PropsRuntime<'main'> & PropsRenderSlots<'harness.panel'>

type ConsoleTab = 'overview' | 'engines' | 'advanced'
type MetricFilter = 'all' | 'completed' | 'issues'
type OverviewScope = { readonly id?: string; readonly sessionId?: string }
type OverviewData = { readonly snapshot: RunSnapshot; readonly updatedAt: number; readonly scope: OverviewScope }

const TABS: readonly { id: ConsoleTab; label: HarnessKey }[] = [
  { id: 'overview', label: 'console.tab.overview' },
  { id: 'engines', label: 'console.tab.engines' },
  { id: 'advanced', label: 'console.tab.advanced' },
]
const FIELD_LABELS: Record<CheckFieldKey, HarnessKey> = {
  installed: 'console.health.field.installed',
  auth: 'console.health.field.auth',
  network: 'console.health.field.network',
  models: 'console.health.field.models',
}

function errorCode(reason: unknown): string {
  if (reason instanceof Error && reason.message) return reason.message
  if (typeof reason === 'string' && reason) return reason
  return 'unknown'
}

function callTone(status: string): 'ok' | 'warn' | 'error' | 'neutral' {
  const outcome = callOutcome(status)
  if (outcome === 'completed') return 'ok'
  if (outcome === 'issue') return status === 'max-tokens' ? 'warn' : 'error'
  return 'neutral'
}

export function EnginePanelFrame({ renderSlot }: EnginePanelFrameProps): ReactNode {
  return <div className={css.frame}>{renderSlot('harness.panel', {})}</div>
}

export function EnginePanelBody({ useCatalog, t, actions }: EnginePanelBodyProps): ReactNode {
  const catalog = useCatalog(value => value)
  const [tab, setTab] = useState<ConsoleTab>('overview')
  const [doc, setDoc] = useState<EngineDocument>()
  const [docVersion, setDocVersion] = useState(0)
  const [docPending, setDocPending] = useState(true)
  const [loadError, setLoadError] = useState<string>()
  const [focus, setFocus] = useState<string>()
  const [pending, setPending] = useState(false)
  const [dirtySource, setDirtySource] = useState<'engine' | 'defaults' | null>(null)
  const editing = dirtySource !== null
  const [notice, setNotice] = useState<HarnessKey>()
  const [error, setError] = useState<HarnessKey>()
  const [overviewData, setOverviewData] = useState<OverviewData>()
  const [overviewError, setOverviewError] = useState<string>()
  const [overviewFetching, setOverviewFetching] = useState(true)
  const [overviewNonce, setOverviewNonce] = useState(0)
  const [manualRefresh, setManualRefresh] = useState(false)
  const [showAllTasks, setShowAllTasks] = useState(false)
  const [confirmStop, setConfirmStop] = useState<string>()
  const [taskPending, setTaskPending] = useState<string>()
  const [taskMessage, setTaskMessage] = useState<{ tone: 'ok' | 'error'; text: string }>()
  const [metricFilter, setMetricFilter] = useState<MetricFilter>('all')
  const [metricLimit, setMetricLimit] = useState(CALLS_PAGE)
  const [checks, setChecks] = useState<CheckRow[]>()
  const [checkedAt, setCheckedAt] = useState<number>()
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState<string>()
  const [checkNotice, setCheckNotice] = useState<HarnessKey>()
  const [showAllHealth, setShowAllHealth] = useState(false)
  const [targetSessionId, setTargetSessionId] = useState('')
  const loadSequence = useRef(0)
  const mounted = useRef(true)
  const checkController = useRef<AbortController | null>(null)
  const overviewRequest = actions.request

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      checkController.current?.abort()
    }
  }, [])

  const loadDocument = useCallback(async () => {
    if (!mounted.current) return
    const sequence = ++loadSequence.current
    setDocPending(true)
    try {
      const next = await actions.load()
      if (!mounted.current || sequence !== loadSequence.current) return
      setDoc(next)
      setLoadError(undefined)
      setError(undefined)
      setNotice(undefined)
      setDocVersion(value => value + 1)
    } catch (reason) {
      if (!mounted.current || sequence !== loadSequence.current) return
      setLoadError(errorCode(reason))
    } finally {
      if (mounted.current && sequence === loadSequence.current) setDocPending(false)
    }
  }, [actions])

  useEffect(() => {
    void loadDocument()
    return () => { loadSequence.current++ }
  }, [loadDocument])

  useEffect(() => {
    if (manualRefresh && !overviewFetching && !docPending) setManualRefresh(false)
  }, [manualRefresh, overviewFetching, docPending])

  const current = doc?.engines.find(row => row.id === focus) ?? doc?.engines[0]
  const scopeId = current?.id ?? ''

  useEffect(() => {
    if (!overviewRequest) {
      setOverviewError('unsupported')
      setOverviewFetching(false)
      return
    }
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined
    const schedule = (busy: boolean) => {
      if (!live || document.hidden) return
      clearTimeout(timer)
      timer = setTimeout(() => { void poll() }, busy ? 2000 : 5000)
    }
    const poll = async () => {
      if (!live) return
      clearTimeout(timer)
      if (document.hidden) {
        setOverviewFetching(false)
        return
      }
      controller?.abort()
      const own = new AbortController()
      controller = own
      setOverviewFetching(true)
      let busy = false
      try {
        const payload: Record<string, string> = {}
        if (scopeId) payload.id = scopeId
        if (targetSessionId) payload.sessionId = targetSessionId
        const next = await overviewRequest('overview', payload, own.signal) as RunSnapshot
        if (!live || own.signal.aborted) return
        setOverviewData({
          snapshot: next, updatedAt: Date.now(),
          scope: { ...scopeId && { id: scopeId }, ...targetSessionId && { sessionId: targetSessionId } },
        })
        setOverviewError(undefined)
        busy = next.tasks.some(task => task.busy)
      } catch (reason) {
        if (!live || own.signal.aborted) return
        setOverviewError(errorCode(reason))
      } finally {
        if (live && own === controller) {
          setOverviewFetching(false)
          schedule(busy)
        }
      }
    }
    const visibility = () => {
      if (document.hidden) {
        clearTimeout(timer)
        controller?.abort()
        setOverviewFetching(false)
      } else {
        void poll()
      }
    }
    document.addEventListener('visibilitychange', visibility)
    void poll()
    return () => {
      live = false
      clearTimeout(timer)
      controller?.abort()
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [overviewRequest, scopeId, targetSessionId, overviewNonce])

  const overview = overviewData?.snapshot
  const hasOverview = overview !== undefined
  const operationSnapshot = useMemo<RunSnapshot | undefined>(() => {
    if (!overviewData || overviewData.scope.id !== current?.id) return undefined
    return overviewData.scope.sessionId === (targetSessionId || undefined)
      ? overviewData.snapshot
      : { ...overviewData.snapshot, current: null, recovery: undefined }
  }, [overviewData, current?.id, targetSessionId])

  useEffect(() => {
    if (!targetSessionId || !overviewData || overviewData.scope.sessionId !== targetSessionId) return
    const snapshot = overviewData.snapshot
    if (!snapshot.current && !snapshot.tasks.some(task => task.sessionId === targetSessionId)) setTargetSessionId('')
  }, [targetSessionId, overviewData])

  const sortedTasks = useMemo(() => [...(overview?.tasks ?? [])].sort((a, b) =>
    Number(b.busy) - Number(a.busy) || a.engine.localeCompare(b.engine) || a.model.localeCompare(b.model) ||
    a.sessionId.localeCompare(b.sessionId)), [overview?.tasks])
  const busyTasks = useMemo(() => sortedTasks.filter(task => task.busy), [sortedTasks])
  const idleTasks = useMemo(() => sortedTasks.filter(task => !task.busy), [sortedTasks])
  const visibleTasks = showAllTasks ? sortedTasks : sortedTasks.slice(0, TASKS_INITIAL)
  const stat = useMemo(() => summarizeMetrics(overview?.metrics ?? []), [overview?.metrics])
  const filteredMetrics = useMemo(() => (overview?.metrics ?? []).filter(row => {
    if (metricFilter === 'all') return true
    const outcome = callOutcome(row.status)
    return metricFilter === 'issues' ? outcome === 'issue' : outcome === 'completed'
  }), [overview?.metrics, metricFilter])
  const visibleMetrics = filteredMetrics.slice(0, metricLimit)
  const metricRemaining = Math.max(0, filteredMetrics.length - metricLimit)

  const healthSummary = useMemo(() => summarizeHealth(checks), [checks])
  const assessments = useMemo(() => checks?.map(assessCheck) ?? [], [checks])
  const attentionHealth = useMemo(() => assessments.filter(row => row.tone === 'warn' || row.tone === 'critical'), [assessments])
  const shownHealth = showAllHealth ? assessments : attentionHealth
  const engines = doc?.engines ?? catalog?.engines ?? []
  const nativeRows = useMemo<ModelRow[]>(() => (catalog?.groups ?? []).flatMap(group =>
    activeEngine(engines, group.id)?.id === NATIVE_ENGINE_ID
      ? group.models.map(model => {
        const limit = contextWindowOf(model)
        return {
          id: model.id, name: model.name, provider: group.id,
          ...limit && { contextWindow: limit },
          ...model.reasoning?.efforts.length && { efforts: model.reasoning.efforts.map(level => String(level.id)) },
          ...model.reasoning?.defaultEffort && { defaultEffort: model.reasoning.defaultEffort },
        }
      }) : []), [engines, catalog?.groups])
  const operationEngines = useMemo<EngineView[]>(() => (doc?.engines ?? []).map(engine => ({
    ...engine, models: engine.id === NATIVE_ENGINE_ID ? nativeRows : engine.models,
  })), [doc?.engines, nativeRows])
  const engineNames = useMemo(() => new Map(engines.map(engine => [engine.id, engine.name])), [engines])
  const modelTotal = useMemo(() => countAvailableModels(doc?.engines, catalog), [doc?.engines, catalog])
  const engineCount = doc ? doc.engines.length : catalog?.engines?.length
  const providers = doc?.providers.filter(row => row.engine === current?.id) ?? []

  const engineModelTotal = (engine: EngineView): number => {
    const keys = new Set<string>()
    for (const row of [...engine.models, ...engine.preferences.models]) keys.add(JSON.stringify([row.provider, row.id]))
    if (engine.id === NATIVE_ENGINE_ID) for (const row of nativeRows) keys.add(JSON.stringify([row.provider, row.id]))
    return keys.size
  }

  const refreshAll = () => {
    if (editing || pending || manualRefresh || docPending) return
    setManualRefresh(true)
    setOverviewNonce(value => value + 1)
    void loadDocument()
  }

  const save = async (preferences: EnginePreferences): Promise<boolean> => {
    if (pending || doc?.revision == null) return false
    setPending(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const next = await actions.save(preferences, doc.revision)
      if (!mounted.current) return false
      setDoc(next)
      setDocVersion(value => value + 1)
      setNotice('settings.saved')
      setDirtySource(source => source === 'engine' ? null : source)
      setOverviewNonce(value => value + 1)
      return true
    } catch (reason) {
      if (!mounted.current) return false
      const code = errorCode(reason)
      setError(code === 'conflict' ? 'settings.conflict' : code === 'invalid' ? 'settings.invalid' : 'settings.saveError')
      return false
    } finally {
      if (mounted.current) setPending(false)
    }
  }

  const openSwitch = async () => {
    if (pending || editing) return
    setPending(true)
    setError(undefined)
    setNotice(undefined)
    try { await actions.openSwitch() }
    catch { if (mounted.current) setError('settings.openError') }
    finally { if (mounted.current) setPending(false) }
  }

  const saveDefaults = async (sessionDefaults: NewSessionDefaults): Promise<boolean> => {
    if (pending || doc?.revision == null) return false
    setPending(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const next = await actions.saveSessionDefaults(sessionDefaults, doc.revision)
      if (!mounted.current) return false
      setDoc(next)
      setDocVersion(value => value + 1)
      setNotice('settings.saved')
      setDirtySource(source => source === 'defaults' ? null : source)
      return true
    } catch (reason) {
      if (!mounted.current) return false
      const code = errorCode(reason)
      setError(code === 'conflict' ? 'settings.conflict' : code === 'invalid' ? 'console.defaults.invalid' : 'settings.saveError')
      return false
    } finally {
      if (mounted.current) setPending(false)
    }
  }

  const openTask = async (task: RunSnapshot['tasks'][number]) => {
    if (!overviewRequest || taskPending) return
    setTaskPending(task.sessionId + ':open')
    setTaskMessage(undefined)
    try {
      await overviewRequest('open', task)
    } catch (reason) {
      if (!mounted.current) return
      const code = errorCode(reason)
      setTaskMessage({ tone: 'error', text: code === 'unknown' ? t('console.actionErrorGeneric') : t('console.actionError', { code }) })
    } finally {
      if (mounted.current) setTaskPending(undefined)
    }
  }

  const stopTask = async (task: RunSnapshot['tasks'][number], action: 'stop' | 'release') => {
    if (!overviewRequest || taskPending) return
    setTaskPending(task.sessionId + ':' + action)
    setConfirmStop(undefined)
    setTaskMessage(undefined)
    try {
      await overviewRequest('stop', task.sessionId)
      if (!mounted.current) return
      setTaskMessage({
        tone: 'ok',
        text: t(action === 'stop' ? 'console.tasks.stopped' : 'console.tasks.released'),
      })
      setOverviewNonce(value => value + 1)
    } catch (reason) {
      if (!mounted.current) return
      const code = errorCode(reason)
      setTaskMessage({ tone: 'error', text: code === 'unknown' ? t('console.actionErrorGeneric') : t('console.actionError', { code }) })
      setOverviewNonce(value => value + 1)
    } finally {
      if (mounted.current) setTaskPending(undefined)
    }
  }

  const runCheck = async () => {
    if (checking || checkController.current) return
    if (!overviewRequest) {
      setCheckError('unsupported')
      return
    }
    const controller = new AbortController()
    checkController.current = controller
    setChecking(true)
    setCheckError(undefined)
    setCheckNotice(undefined)
    try {
      const rows = await overviewRequest('check', undefined, controller.signal) as CheckRow[]
      controller.signal.throwIfAborted()
      if (!mounted.current || checkController.current !== controller) return
      setChecks(Array.isArray(rows) ? rows : [])
      setCheckedAt(Date.now())
      setShowAllHealth(false)
    } catch (reason) {
      if (!mounted.current || checkController.current !== controller) return
      if (controller.signal.aborted) setCheckNotice('console.health.cancelled')
      else setCheckError(errorCode(reason))
    } finally {
      if (checkController.current === controller) {
        checkController.current = null
        if (mounted.current) setChecking(false)
      }
    }
  }
  const autoCheckStarted = useRef(false)
  useEffect(() => {
    if (autoCheckStarted.current || !overviewRequest) return
    autoCheckStarted.current = true
    void runCheck()
  }, [overviewRequest])

  const selectTab = (next: ConsoleTab) => {
    if (next === tab) return
    if (tab === 'overview') setConfirmStop(undefined)
    setTab(next)
  }

  const selectFilter = (next: MetricFilter) => {
    setMetricFilter(next)
    setMetricLimit(CALLS_PAGE)
  }

  const syncState = overviewError ? 'error' : overviewData ? 'live' : 'loading'
  const syncText = overviewError
    ? overviewData ? t('console.stale', { time: formatClock(overviewData.updatedAt) }) : t('console.syncError')
    : overviewData ? t('console.updated', { time: formatClock(overviewData.updatedAt) }) : t('console.syncing')

  const tasksValue = hasOverview ? String(busyTasks.length) : '—'
  const tasksUnit = hasOverview ? t('console.stat.tasksUnit', { total: sortedTasks.length }) : undefined
  const tasksHint = !hasOverview
    ? overviewError ? t('console.stat.tasksUnavailableHint') : t('console.syncing')
    : busyTasks.length > 0 ? t('console.stat.tasksBusyHint')
      : idleTasks.length > 0 ? t('console.stat.tasksIdleHint', { n: idleTasks.length })
        : t('console.stat.tasksEmptyHint')
  const tasksTone = hasOverview && busyTasks.length > 0 ? 'info' : 'neutral'

  let healthValue: string
  let healthHint: string
  let healthTone: string
  if (checking && !checks) {
    healthValue = t('console.stat.healthChecking')
    healthHint = t('console.stat.healthCheckingHint')
    healthTone = 'info'
  } else if (!checks || healthSummary.total === 0) {
    healthValue = t('console.stat.healthPending')
    healthHint = checks ? t('console.health.noRows') : checkError ? t('console.stat.healthRetryHint') : t('console.stat.healthPendingHint')
    healthTone = 'neutral'
  } else if (healthSummary.state === 'ok') {
    healthValue = t('console.stat.healthHealthy')
    healthHint = t('console.stat.healthHealthyHint', { healthy: healthSummary.healthy, total: healthSummary.total })
    healthTone = 'ok'
  } else if (healthSummary.state === 'critical') {
    healthValue = t('console.stat.healthCritical', { n: healthSummary.critical })
    healthHint = t('console.stat.healthUnverifiedHint', { healthy: healthSummary.healthy, warning: healthSummary.warning, unknown: healthSummary.unknown, critical: healthSummary.critical })
    healthTone = 'error'
  } else if (healthSummary.state === 'unknown') {
    healthValue = t('console.stat.healthUnverified', { n: healthSummary.unknown })
    healthHint = t('console.stat.healthUnverifiedHint', { healthy: healthSummary.healthy, warning: healthSummary.warning, unknown: healthSummary.unknown, critical: healthSummary.critical })
    healthTone = 'neutral'
  } else {
    healthValue = t('console.stat.healthWarning', { n: healthSummary.warning })
    healthHint = t('console.stat.healthUnverifiedHint', { healthy: healthSummary.healthy, warning: healthSummary.warning, unknown: healthSummary.unknown, critical: healthSummary.critical })
    healthTone = 'warn'
  }

  const enginesValue = engineCount === undefined ? '—' : String(engineCount)
  const enginesUnit = engineCount === undefined ? undefined : t('console.stat.enginesUnit')
  const enginesHint = doc
    ? modelTotal === undefined ? t('console.stat.modelsLoading') : t('console.stat.modelsHint', { n: modelTotal })
    : loadError
      ? catalog?.engines?.length ? t('console.stat.enginesFallbackHint') : t('console.stat.enginesUnavailableHint')
      : catalog?.engines?.length
        ? modelTotal === undefined ? t('console.stat.modelsLoading') : t('console.stat.modelsHint', { n: modelTotal })
        : t('console.syncing')

  const callsRate = hasOverview ? stat.successRate : undefined
  const callsHint = !hasOverview
    ? overviewError ? t('console.stat.callsUnavailable') : t('console.syncing')
    : stat.total > 0 ? t('console.stat.callsHint', { total: stat.total, completed: stat.completed })
      : t('console.stat.callsEmpty')
  const callsTone = stat.total > 0 ? stat.issues > 0 ? 'warn' : 'ok' : 'neutral'

  const healthLabel = (tone: string): string => tone === 'ok'
    ? t('console.health.ok') : tone === 'critical' ? t('console.health.critical')
      : tone === 'warn' ? t('console.health.warn') : t('console.health.unknown')
  const callLabel = (status: string): string => status === 'completed'
    ? t('console.calls.completed') : status === 'failed' || status === 'error'
      ? t('console.calls.failed') : status === 'max-tokens'
        ? t('console.calls.truncated') : status === 'cancelled' || status === 'aborted'
          ? t('console.calls.cancelled') : status || '—'

  return (
    <section className={ui.console} aria-label={t('console.title')}>
      <header className={ui.header}>
        <div className={ui.heading}>
          <div className={ui.titleRow}>
            <span className={ui.logo} aria-hidden><IconHubOutlineRegular size={20} /></span>
            <h1>{t('console.title')}</h1>
          </div>
          <p className={ui.subtitle}>{t('console.subtitle')}</p>
          <span className={ui.scope}><span className={ui.scopeDot} aria-hidden />{t('console.scope')}</span>
        </div>
        <div className={ui.headerActions}>
          <span className={ui.sync} data-state={syncState}>{syncText}</span>
          <Tooltip label={editing ? t('console.editingHint') : undefined} side="bottom" delayMs={250} maxWidth={320}>
            <span className={ui.tipWrap}>
              <button type="button" className={`${ui.btn} ${ui.btnRefresh}`}
                disabled={editing || pending || manualRefresh || docPending}
                onClick={refreshAll}>
                <IconRefreshOutlineRegular className={ui.refreshIcon} data-busy={manualRefresh || docPending || pending} size={15} aria-hidden />
                {t('console.refresh')}
              </button>
            </span>
          </Tooltip>
        </div>
      </header>

      <div className={ui.tabs} role="group" aria-label={t('console.tabs.aria')}>
        {TABS.map(item => (
          <button type="button" key={item.id} className={ui.tab} aria-pressed={tab === item.id}
            aria-controls={`console-panel-${item.id}`} onClick={() => selectTab(item.id)}>
            {t(item.label)}
            {item.id === 'engines' && editing && <span className={ui.tabDot} aria-hidden />}
          </button>
        ))}
      </div>
      {editing && <p className={ui.editingBanner} role="status"><span className={ui.editingDot} aria-hidden />{t('console.editingHint')}</p>}

      <div className={ui.kpis}>
        <article className={ui.stat} data-tone={tasksTone} aria-label={t('console.stat.tasks')}>
          <div className={ui.statTop}><span className={ui.statIcon} aria-hidden><IconPlayOutlineRegular size={16} /></span><span className={ui.statLabel}>{t('console.stat.tasks')}</span></div>
          <p className={ui.statValue}><strong>{tasksValue}</strong>{tasksUnit && <span className={ui.statUnit}>{tasksUnit}</span>}</p>
          <p className={ui.statHint}>{tasksHint}</p>
        </article>
        <article className={ui.stat} data-tone={healthTone} aria-label={t('console.stat.health')}>
          <div className={ui.statTop}><span className={ui.statIcon} aria-hidden><IconShieldOutlineRegular size={16} /></span><span className={ui.statLabel}>{t('console.stat.health')}</span></div>
          <p className={ui.statValue}><strong className={ui.statPhrase}>{healthValue}</strong></p>
          <p className={ui.statHint}>{healthHint}</p>
        </article>
        <article className={ui.stat} data-tone="neutral" aria-label={t('console.stat.engines')}>
          <div className={ui.statTop}><span className={ui.statIcon} aria-hidden><IconHubOutlineRegular size={16} /></span><span className={ui.statLabel}>{t('console.stat.engines')}</span></div>
          <p className={ui.statValue}><strong>{enginesValue}</strong>{enginesUnit && <span className={ui.statUnit}>{enginesUnit}</span>}</p>
          <p className={ui.statHint}>{enginesHint}</p>
        </article>
        <article className={ui.stat} data-tone={callsTone} aria-label={t('console.stat.calls')}>
          <div className={ui.statTop}><span className={ui.statIcon} aria-hidden><IconCheckOutlineRegular size={16} /></span><span className={ui.statLabel}>{t('console.stat.calls')}</span></div>
          <p className={ui.statValue}><strong>{callsRate === undefined ? '—' : callsRate}</strong>{callsRate !== undefined && <span className={ui.statUnit}>%</span>}</p>
          <p className={ui.statHint}>{callsHint}</p>
        </article>
      </div>

      {(overviewError || loadError) && <div className={ui.alerts}>
        {overviewError && (
          <div className={ui.alert} data-tone="error" role="alert">
            <span className={ui.alertIcon} aria-hidden><IconWarningTriangleOutlineRegular size={17} /></span>
            <div className={ui.alertBody}>
              <strong>{t('console.overviewErrorTitle')}</strong>
              <p>{t('console.overviewErrorBody', { code: overviewError })}</p>
            </div>
            <button type="button" className={ui.btnSmall} onClick={() => setOverviewNonce(value => value + 1)}>{t('console.retry')}</button>
          </div>
        )}
        {loadError && (
          <div className={ui.alert} data-tone={doc ? 'warning' : 'error'} role="alert">
            <span className={ui.alertIcon} aria-hidden><IconWarningTriangleOutlineRegular size={17} /></span>
            <div className={ui.alertBody}>
              <strong>{doc ? t('console.configStale', { code: loadError }) : t('console.configErrorTitle')}</strong>
              {!doc && <p>{t('console.configErrorBody', { code: loadError })}</p>}
            </div>
            <button type="button" className={ui.btnSmall} disabled={docPending || editing || pending}
              onClick={() => { void loadDocument() }}>{t('console.retry')}</button>
          </div>
        )}
      </div>}

      {tab === 'overview' && (
        <div id="console-panel-overview" className={`${ui.tabPanel} ${ui.overviewGrid}`}>
          <section className={`${ui.card} ${ui.tasksCard}`} aria-labelledby="console-tasks-title">
            <header className={ui.cardHead}>
              <div><h2 id="console-tasks-title">{t('console.tasks.title')}</h2><p>{t('console.tasks.subtitle')}</p></div>
              {hasOverview && <span className={ui.countBadge}>{t('console.tasks.summary', { busy: busyTasks.length, idle: idleTasks.length })}</span>}
            </header>
            {taskMessage && <p className={ui.feedback} data-tone={taskMessage.tone} role={taskMessage.tone === 'error' ? 'alert' : 'status'}>{taskMessage.text}</p>}
            {!hasOverview ? (
              <div className={ui.empty}><strong>{overviewError ? t('console.stat.tasksUnavailableHint') : t('console.syncing')}</strong></div>
            ) : sortedTasks.length === 0 ? (
              <div className={ui.empty}><strong>{t('console.tasks.emptyTitle')}</strong><p>{t('console.tasks.emptyBody')}</p></div>
            ) : <>
              <ul className={ui.taskList}>
                {visibleTasks.map(task => {
                  const busyKey = task.sessionId + ':' + (task.busy ? 'stop' : 'release')
                  const openKey = task.sessionId + ':open'
                  return (
                    <li key={task.sessionId} className={ui.task} data-busy={task.busy}>
                      <div className={ui.taskMain}>
                        <div className={ui.taskTitle}>
                          <span className={ui.statusDot} data-tone={task.busy ? 'info' : 'neutral'} aria-hidden />
                          <strong>{engineNames.get(task.engine) ?? task.engine}</strong>
                          <span className={ui.taskModel}>{task.model || '—'}</span>
                          <span className={ui.badge} data-tone={task.busy ? 'info' : 'neutral'}>{task.busy ? t('console.tasks.running') : t('console.tasks.idle')}</span>
                        </div>
                        <Tooltip label={task.sessionId} side="top" delayMs={250} maxWidth={360}>
                          <span className={ui.meta}>{t('console.tasks.session', { id: shortId(task.sessionId) })}</span>
                        </Tooltip>
                      </div>
                      {task.busy && confirmStop === task.sessionId ? (
                        <div className={ui.confirm} role="group" aria-label={t('console.tasks.confirmTitle')}>
                          <div><strong>{t('console.tasks.confirmTitle')}</strong><p>{t('console.tasks.confirmBody')}</p></div>
                          <button type="button" className={`${ui.btn} ${ui.btnDanger}`} disabled={!!taskPending}
                            onClick={() => { void stopTask(task, 'stop') }}>{t('console.tasks.confirm')}</button>
                          <button type="button" className={ui.btn} disabled={!!taskPending}
                            onClick={() => setConfirmStop(undefined)}>{t('console.tasks.cancel')}</button>
                        </div>
                      ) : (
                        <div className={ui.taskActions}>
                          <button type="button" className={ui.btn} disabled={!!taskPending}
                            onClick={() => { void openTask(task) }}>{t('console.tasks.open')}</button>
                          {task.busy ? (
                            <button type="button" className={`${ui.btn} ${ui.btnDangerQuiet}`} disabled={!!taskPending}
                              onClick={() => { setTaskMessage(undefined); setConfirmStop(task.sessionId) }}>{t('console.tasks.stop')}</button>
                          ) : (
                            <button type="button" className={ui.btn} disabled={!!taskPending}
                              onClick={() => { void stopTask(task, 'release') }}>{taskPending === busyKey ? t('console.syncing') : t('console.tasks.release')}</button>
                          )}
                        </div>
                      )}
                      {taskPending === openKey && <span className={ui.meta}>{t('console.syncing')}</span>}
                    </li>
                  )
                })}
              </ul>
              {sortedTasks.length > TASKS_INITIAL && <div className={ui.moreRow}>
                <button type="button" className={ui.btn} onClick={() => setShowAllTasks(value => !value)}>
                  {showAllTasks ? t('console.tasks.showLess') : t('console.tasks.showMore', { n: sortedTasks.length - TASKS_INITIAL })}
                </button>
              </div>}
            </>}
          </section>

          <section className={`${ui.card} ${ui.healthCard}`} aria-labelledby="console-health-title">
            <header className={ui.cardHead}>
              <div>
                <h2 id="console-health-title">{t('console.health.title')}</h2>
                <p>{checkedAt ? t('console.health.checkedAt', { time: formatClock(checkedAt) }) : t('console.health.subtitle')}</p>
              </div>
              {checking ? (
                <button type="button" className={ui.btn} onClick={() => checkController.current?.abort()}>{t('console.health.cancel')}</button>
              ) : (
                <button type="button" className={`${ui.btn} ${!checks ? ui.btnPrimary : ''}`} disabled={!overviewRequest}
                  onClick={() => { void runCheck() }}>
                  {checkError ? t('console.health.retry') : checks ? t('console.health.recheck') : t('console.health.check')}
                </button>
              )}
            </header>
            {checking && <p className={ui.statusLine} role="status"><span className={ui.spinner} aria-hidden />{t('console.health.checkingBody')}</p>}
            {checkNotice && <p className={ui.feedback} data-tone="ok" role="status">{t(checkNotice)}</p>}
            {checkError && <div className={ui.inlineError} role="alert">
              <IconWarningTriangleOutlineRegular size={15} aria-hidden />
              <span>{checkError === 'unknown' ? t('console.health.errorGeneric') : t('console.health.error', { code: checkError })}</span>
            </div>}
            {!checks ? (
              !checking && !checkError && <div className={ui.empty}><strong>{t('console.health.emptyTitle')}</strong><p>{t('console.health.emptyBody')}</p></div>
            ) : assessments.length === 0 ? (
              <div className={ui.empty}><p>{t('console.health.noRows')}</p></div>
            ) : (
              <>
                <p className={ui.healthSummaryLine} role="status">{t('console.health.summary', {
                  healthy: healthSummary.healthy, warning: healthSummary.warning,
                  unknown: healthSummary.unknown, critical: healthSummary.critical,
                })}</p>
                {shownHealth.length === 0 ? (
                  <div className={ui.empty}><p>{t('console.health.noAttention')}</p></div>
                ) : (
                  <ul className={ui.healthList} data-health-scope={showAllHealth ? 'all' : 'attention'}>
                {shownHealth.map(row => (
                  <li key={row.name} className={ui.healthRow} data-tone={row.tone}>
                    <div className={ui.healthHead}>
                      <strong>{row.name}</strong>
                      <span className={ui.badge} data-tone={row.tone}>{healthLabel(row.tone)}</span>
                    </div>
                    <dl className={ui.fields}>
                      {row.fields.map(field => (
                        <div key={field.key} className={ui.field}>
                          <dt><span className={ui.statusDot} data-tone={field.tone} aria-hidden />{t(FIELD_LABELS[field.key])}</dt>
                          <dd>{field.value}</dd>
                        </div>
                      ))}
                    </dl>
                  </li>
                ))}
                  </ul>
                )}
                <div className={ui.moreRow}>
                  <button type="button" className={ui.btn} aria-expanded={showAllHealth}
                    onClick={() => { setShowAllHealth(value => !value) }}>
                    {showAllHealth ? t('console.health.showAttention') : t('console.health.showAll', { n: assessments.length })}
                  </button>
                </div>
              </>
            )}
          </section>

          <section className={`${ui.card} ${ui.callsCard}`} aria-labelledby="console-calls-title">
            <header className={ui.cardHead}>
              <div><h2 id="console-calls-title">{t('console.calls.title')}</h2><p>{t('console.calls.subtitle')}</p></div>
              <div className={ui.segments} role="group" aria-label={t('console.calls.filterAria')}>
                {([
                  ['all', 'console.calls.filterAll'], ['completed', 'console.calls.filterCompleted'], ['issues', 'console.calls.filterIssues'],
                ] as const).map(([id, key]) => (
                  <button type="button" key={id} className={ui.segment} aria-pressed={metricFilter === id}
                    onClick={() => selectFilter(id)}>{t(key)}</button>
                ))}
              </div>
            </header>
            {!hasOverview ? (
              <div className={ui.empty}><strong>{overviewError ? t('console.stat.callsUnavailable') : t('console.syncing')}</strong></div>
            ) : stat.total === 0 ? (
              <div className={ui.empty}><strong>{t('console.calls.emptyTitle')}</strong><p>{t('console.calls.emptyBody')}</p></div>
            ) : filteredMetrics.length === 0 ? (
              <div className={ui.empty}><p>{t('console.calls.noMatch')}</p></div>
            ) : <>
              <ol className={ui.callList}>
                {visibleMetrics.map((row: TurnMetrics, index) => {
                  const tone = callTone(row.status)
                  return (
                    <li key={row.started + '\u0000' + row.sessionId + '\u0000' + index} className={ui.call} data-tone={tone}>
                      <div className={ui.callHead}>
                        <span className={ui.statusDot} data-tone={tone} aria-hidden />
                        <strong>{row.engine} · {row.model}</strong>
                        <span className={ui.badge} data-tone={tone}>{callLabel(row.status)}</span>
                        <span className={ui.callTime}>{formatClock(row.started)}</span>
                      </div>
                      <div className={ui.callMetrics}>
                        <span>{t('console.calls.duration', { value: formatDuration(row.durationMs) })}</span>
                        <span>{t('console.calls.firstToken', { value: formatDuration(row.firstMs) })}</span>
                        <span>{t('console.calls.tokens', { input: formatCount(row.input), output: formatCount(row.output) })}</span>
                        <span>{t('console.calls.cost', { cost: formatCost(row.costUsd) })}</span>
                      </div>
                    </li>
                  )
                })}
              </ol>
              {metricRemaining > 0 && <div className={ui.moreRow}>
                <button type="button" className={ui.btn} onClick={() => setMetricLimit(value => value + Math.min(10, metricRemaining))}>
                  {t('console.calls.more', { n: Math.min(10, metricRemaining) })}
                </button>
              </div>}
            </>}
          </section>
        </div>
      )}

      <div id="console-panel-engines" className={`${ui.tabPanel} ${ui.enginesPanel}`} hidden={tab !== 'engines'}>
        <header className={ui.sectionHead}>
          <h2>{t('console.engines.title')}</h2>
          <p>{t('console.engines.subtitle')}</p>
        </header>
        {doc && <section className={`${ui.card} ${ui.defaultsCard}`} aria-labelledby="console-defaults-title">
          <SessionDefaultsEditor key={'defaults/' + String(doc.revision) + '/' + String(docVersion)}
            defaults={doc.sessionDefaults ?? {}} engines={doc.engines} nativeModels={nativeRows}
            writable={doc.revision !== null} pending={pending} blocked={dirtySource === 'engine'}
            onEdit={dirty => {
              setDirtySource(source => dirty ? 'defaults' : source === 'defaults' ? null : source)
              setNotice(undefined)
              if (error !== 'settings.conflict') setError(undefined)
            }} onSave={saveDefaults} t={t} />
        </section>}
        {doc && error && <p role="alert" className={ui.error}>{t(error)}</p>}
        {doc && notice && <p role="status" className={ui.notice}>{t(notice)}</p>}
        {!doc ? (
          <div className={`${ui.card} ${ui.placeholder}`}>
            <p>{docPending ? t('settings.loading') : t('console.engines.unavailable')}</p>
          </div>
        ) : current ? (
          <div className={ui.enginesLayout}>
            <div className={ui.roster} role="group" aria-label={t('console.engines.listAria')}>
              <ul className={ui.rosterList}>
                {doc.engines.map(engine => {
                  const selected = engine.id === current.id
                  const native = engine.id === NATIVE_ENGINE_ID
                  const preferred = engine.preferences.preferred
                  const route = preferred
                    ? preferred.provider + ' / ' + preferred.model
                    : engine.provider ? engine.provider + ' / ' + engine.model : t('console.engines.nativeRoute')
                  return (
                    <li key={engine.id}>
                      <button type="button" className={ui.rosterItem} aria-pressed={selected}
                        disabled={(editing && !selected) || pending || docPending}
                        onClick={() => {
                          if (selected) return
                          setFocus(engine.id)
                          setNotice(undefined)
                          setError(undefined)
                        }}>
                        <span className={ui.rosterTop}>
                          <strong>{engine.name}</strong>
                          {selected && <span className={ui.currentMark} aria-hidden><IconCheckOutlineRegular size={15} /></span>}
                        </span>
                        <span className={ui.rosterRoute}>{route}</span>
                        <span className={ui.rosterMeta}>
                          <span>{native ? t('console.engines.kindNative') : t('console.engines.kindExternal')}</span>
                          <span>{t('console.engines.modelCount', { n: engineModelTotal(engine) })}</span>
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
            <article className={ui.detailPanel} aria-label={current.name}>
              <header className={ui.detailHead}>
                <h2>{current.name}</h2>
                <span className={ui.badge} data-tone="neutral">{current.id === NATIVE_ENGINE_ID ? t('console.engines.kindNative') : t('console.engines.kindExternal')}</span>
              </header>
              {doc.revision === null && <p className={ui.readonly}>{t('settings.readonly')}</p>}
              <EngineEditor key={current.id + '/' + String(doc.revision) + '/' + String(docVersion)}
                engine={current} models={current.id === NATIVE_ENGINE_ID ? nativeRows : current.models}
                writable={doc.revision !== null} pending={pending} blocked={dirtySource === 'defaults'} onSave={save}
                onEdit={dirty => {
                  if (dirty) setFocus(current.id)
                  setDirtySource(source => dirty ? 'engine' : source === 'engine' ? null : source)
                  setNotice(undefined)
                  if (error !== 'settings.conflict') setError(undefined)
                }} t={t} />
              {(providers.length > 0 || doc.canOpenSwitch) && <section className={ui.switchCard} aria-label="CC Switch">
                <div className={ui.switchHead}>
                  <h3>CC Switch</h3>
                  {doc.canOpenSwitch && <button type="button" className={ui.btn} disabled={pending || editing}
                    onClick={() => { void openSwitch() }}>{t('settings.open')}</button>}
                </div>
                {providers.length > 0 && <>
                  <ul className={ui.providers}>
                    {providers.map(row => (
                      <li key={row.id} data-active={row.current}>
                        {row.current && <IconCheckOutlineRegular size={14} aria-hidden />}
                        <span>{row.name}</span>
                        {row.current && <span className={ui.providerCurrent}>{t('settings.current')}</span>}
                      </li>
                    ))}
                  </ul>
                  <p className={ui.hint}>{t('settings.providers')}</p>
                </>}
              </section>}
            </article>
          </div>
        ) : <div className={`${ui.card} ${ui.placeholder}`}><p>{t('console.advanced.noEngines')}</p></div>}
      </div>

      {tab === 'advanced' && (
        <div id="console-panel-advanced" className={ui.tabPanel}>
          <header className={ui.sectionHead}>
            <h2>{t('console.advanced.title')}</h2>
            <p>{t('console.advanced.subtitle')}</p>
          </header>
          {!doc ? (
            <div className={`${ui.card} ${ui.placeholder}`}><p>{docPending ? t('settings.loading') : t('console.engines.unavailable')}</p></div>
          ) : !current ? (
            <div className={`${ui.card} ${ui.placeholder}`}><p>{t('console.advanced.noEngines')}</p></div>
          ) : (
            <div className={`${ui.card} ${ui.advancedCard}`}>
              <div className={ui.targets}>
                <label>
                  <span>{t('console.advanced.targetEngine')}</span>
                  <select value={current.id} disabled={editing || pending || docPending}
                    onChange={event => {
                      setFocus(event.target.value)
                      setNotice(undefined)
                      setError(undefined)
                    }}>
                    {doc.engines.map(engine => <option key={engine.id} value={engine.id}>{engine.name}</option>)}
                  </select>
                </label>
                <label>
                  <span>{t('console.advanced.targetSession')}</span>
                  <select value={targetSessionId} disabled={editing}
                    onChange={event => {
                      setTargetSessionId(event.target.value)
                      setTaskMessage(undefined)
                    }}>
                    <option value="">{t('console.advanced.noSessionOption')}</option>
                    {sortedTasks.map(task => (
                      <option key={task.sessionId} value={task.sessionId}>
                        {`${engineNames.get(task.engine) ?? task.engine} · ${task.model || '—'} · ${shortId(task.sessionId)}`}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {!sortedTasks.length && <p className={ui.hint}>{t('console.advanced.noTasksOption')}</p>}
              {!targetSessionId && <p className={ui.hint}>{t('console.advanced.needSession')}</p>}
              {overviewRequest ? (
                <Operations request={overviewRequest} sessionId={targetSessionId || undefined} current={current}
                  engines={operationEngines} providers={providers} snapshot={operationSnapshot}
                  editing={editing || pending || docPending} refresh={() => {
                    setOverviewNonce(value => value + 1)
                    void loadDocument()
                  }} />
              ) : <p className={ui.hint}>{t('console.advanced.unsupported')}</p>}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export function EnginePanelIcon({ size }: { size: number }): ReactNode {
  return <IconHubOutlineRegular size={size} />
}
