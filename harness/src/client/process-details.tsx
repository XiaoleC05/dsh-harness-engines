/** Hover details and expanded drawers for the external-engine process and subagent panel rows. */
import { useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { DiffBlock, StateDot, TerminalBlock } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { DiffBlockLabels, TerminalBlockLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { EngineProcessStatus, EngineTool, HarnessSubagent } from '../preferences.ts'
import type { ProcessSnapshot, ProcessSource } from './processes.ts'
import type { ProcessTranslate } from './process-locales.ts'
import {
  agentDotState, agentDurationMs, agentStatusText, agentTitle, agentTokens, clean, extractToolDiffs, formatContext,
  formatDuration, formatTokensCompact, isActiveTool, isProcessActive, planSteps, processDotState, processElapsedMs,
  processEngineLabel, processModelLabel, processStatusText, PROCESS_ITEM_ID, realNumber, selectProcessTools,
  toolCategory, toolCommand, toolDotState, toolDurationMs, toolStatusLabel, toolTitle,
} from './process-details-model.ts'
import css from './process-details.module.css'

/** Injected into every process/subagent item slot: the shared, reference-counted process observer. */
export interface ProcessDetailsInjected {
  readonly observe: (sessionId: SessionId) => ProcessSource
}

interface ProcessLocaleProps {
  readonly t: ProcessTranslate
}

/** Props received by the hover-card body slot components. */
export type ProcessHoverDetailsProps = PropsRuntime<'conversation.session.panel.activity.item.details'> & InjectFace<ProcessDetailsInjected> & ProcessLocaleProps

/** Props received by the expanded drawer slot components. */
export type ProcessDetailsPanelProps = PropsRuntime<'conversation.session.panel.activity.item.content'> & InjectFace<ProcessDetailsInjected> & ProcessLocaleProps

const EMPTY_SNAPSHOT: ProcessSnapshot = { engine: null, status: 'idle', error: null, updatedAt: null, retrying: false }
const EMPTY_SOURCE: ProcessSource = {
  getSnapshot: () => EMPTY_SNAPSHOT,
  subscribe: () => () => {},
  refresh: () => {},
}

function useProcessSnapshot(observe: ProcessDetailsInjected['observe'] | undefined, sessionId: SessionId | undefined): ProcessSnapshot {
  const source = useMemo(() => {
    if (typeof observe !== 'function' || typeof sessionId !== 'string') return EMPTY_SOURCE
    try {
      const candidate = observe(sessionId)
      if (candidate !== null && typeof candidate === 'object' && typeof candidate.subscribe === 'function' && typeof candidate.getSnapshot === 'function') return candidate
    } catch {
      // Fall through to the inert source when the observer is unavailable.
    }
    return EMPTY_SOURCE
  }, [observe, sessionId])
  return useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
}

function terminalLabels(t: ProcessTranslate): TerminalBlockLabels {
  return {
    commandLine: n => t('process.terminal.commandLine', { n }),
    signal: signal => t('process.terminal.signal', { signal }),
    exitCode: code => t('process.terminal.exitCode', { code }),
    noExitCode: t('process.terminal.noExitCode'),
    running: t('process.terminal.running'),
    failed: t('process.terminal.failed'),
    done: t('process.terminal.done'),
    copy: t('process.terminal.copy'),
    copied: t('process.terminal.copied'),
    noOutput: t('process.terminal.noOutput'),
    collapseAria: t('process.terminal.collapseAria'),
    collapse: t('process.terminal.collapse'),
    expandAria: hidden => t('process.terminal.expandAria', { hidden }),
    expand: hidden => t('process.terminal.expand', { hidden }),
  }
}

function diffLabels(t: ProcessTranslate): DiffBlockLabels {
  return {
    codeLabel: t('process.code.label'),
    wrapLabel: t('process.code.wrap'),
    unwrapLabel: t('process.code.unwrap'),
    copy: t('process.terminal.copy'),
    copied: t('process.terminal.copied'),
    collapseAria: t('process.terminal.collapseAria'),
    expandAria: hidden => t('process.terminal.expandAria', { hidden }),
    collapse: t('process.terminal.collapse'),
    expand: hidden => t('process.terminal.expand', { hidden }),
  }
}

interface HoverToolRowProps {
  readonly tool: EngineTool
  readonly t: ProcessTranslate
  readonly now: number
}

function HoverToolRow({ tool, t, now }: HoverToolRowProps): ReactNode {
  const title = toolTitle(tool)
  const summary = clean(tool.summary)
  const error = clean(tool.error)
  const duration = toolDurationMs(tool, now)
  const statusLabel = toolStatusLabel(tool.status, t)
  const exitCode = typeof tool.exitCode === 'number' && Number.isFinite(tool.exitCode) ? tool.exitCode : undefined
  return (
    <li className={css.hoverTool} data-process-hover-tool={tool.id} data-tool-status={tool.status} data-tool-kind={toolCategory(tool)}>
      <span className={css.toolDot} role="img" aria-label={statusLabel}>
        <StateDot state={toolDotState(tool.status)} size={10} />
      </span>
      <span className={css.hoverToolMain}>
        <span className={css.hoverToolTitle}>{title}</span>
        {summary !== undefined && summary !== title && <span className={css.hoverToolSummary}>{summary}</span>}
        {error !== undefined && <span className={css.toolError}>{error}</span>}
      </span>
      <span className={css.hoverToolMeta}>
        {duration !== undefined && <span>{t('process.metric.duration', { value: formatDuration(duration) })}</span>}
        {exitCode !== undefined && <span>{t('process.metric.exitCode', { value: exitCode })}</span>}
      </span>
    </li>
  )
}

/** Compact hover body for the process row: key mode/context/plan facts plus current/recent tool calls. */
export function ProcessHoverBody({ engine, t, now = Date.now() }: { readonly engine: EngineProcessStatus; readonly t: ProcessTranslate; readonly now?: number }): ReactNode {
  const tools = selectProcessTools(engine.tools, 4)
  const current = tools.filter(isActiveTool)
  const recent = tools.filter(tool => !isActiveTool(tool))
  const mode = clean(engine.mode)
  const context = formatContext(engine)
  const plan = planSteps(engine)
  if (current.length === 0 && recent.length === 0 && mode === undefined && context === undefined && plan.length === 0) return null
  return (
    <div className={css.hover} data-process-hover="process">
      {mode !== undefined || context !== undefined ? (
        <div className={css.hoverMeta}>
          {mode !== undefined && <span className={css.chip}>{t('process.field.mode', { value: mode })}</span>}
          {context !== undefined && <span className={css.chip} data-process-hover-context="">{t('process.field.context', { value: context })}</span>}
        </div>
      ) : null}
      {plan.length > 0 && (
        <div className={css.hoverSection} data-process-hover-plan="">
          <div className={css.sectionLabel}>{t('process.section.plan')}</div>
          <ul className={css.planList}>{plan.map((step, index) => <li key={index}>{step}</li>)}</ul>
        </div>
      )}
      {current.length > 0 && (
        <div className={css.hoverSection} data-process-hover-group="current">
          <div className={css.sectionLabel}>{t('process.tools.current')}</div>
          <ul className={css.toolList}>{current.map(tool => <HoverToolRow key={tool.id} tool={tool} t={t} now={now} />)}</ul>
        </div>
      )}
      {recent.length > 0 && (
        <div className={css.hoverSection} data-process-hover-group="recent">
          <div className={css.sectionLabel}>{t('process.tools.recent')}</div>
          <ul className={css.toolList}>{recent.map(tool => <HoverToolRow key={tool.id} tool={tool} t={t} now={now} />)}</ul>
        </div>
      )}
    </div>
  )
}

/** Compact hover body for a subagent: localized state, role/model/activity/source and real usage facts. */
export function SubagentHoverBody({ agent, t }: { readonly agent: HarnessSubagent; readonly t: ProcessTranslate }): ReactNode {
  const role = clean(agent.role)
  const model = clean(agent.model)
  const activity = clean(agent.lastActivity)
  const source = clean(agent.parentId)
  const tokens = agentTokens(agent)
  const duration = agentDurationMs(agent)
  const background = agent.background === true
  if (role === undefined && model === undefined && activity === undefined && source === undefined && !background && tokens === undefined && duration === undefined) return null
  return (
    <div className={css.hover} data-process-hover="agents" data-agent-id={agent.id}>
      <div className={css.hoverStatus} data-agent-hover-status="">
        <StateDot state={agentDotState(agent.status)} size={10} />
        <span>{agentStatusText(agent, t)}</span>
      </div>
      <div className={css.hoverMeta}>
        {role !== undefined && <span className={css.chip}>{t('process.field.role', { value: role })}</span>}
        {model !== undefined && <span className={css.chip}>{t('process.field.model', { value: model })}</span>}
        {background && <span className={css.chip}>{t('process.background')}</span>}
        {duration !== undefined && <span className={css.chip}>{t('process.metric.duration', { value: formatDuration(duration) })}</span>}
        {tokens !== undefined && <span className={css.chip}>{t('process.metric.tokens', { value: formatTokensCompact(tokens) })}</span>}
      </div>
      {activity !== undefined && <div className={css.hoverLine}>{t('process.field.activity', { value: activity })}</div>}
      {source !== undefined && <div className={css.hoverLine}>{t('process.field.source', { value: source })}</div>}
    </div>
  )
}

interface ToolDetailRowProps {
  readonly tool: EngineTool
  readonly t: ProcessTranslate
  readonly now: number
}

function ToolDetailRow({ tool, t, now }: ToolDetailRowProps): ReactNode {
  const diffs = useMemo(() => extractToolDiffs(tool), [tool])
  const category = toolCategory(tool)
  const title = toolTitle(tool)
  const summary = clean(tool.summary)
  const error = clean(tool.error)
  const duration = toolDurationMs(tool, now)
  const statusLabel = toolStatusLabel(tool.status, t)
  const exitCode = typeof tool.exitCode === 'number' && Number.isFinite(tool.exitCode) ? tool.exitCode : undefined
  const output = typeof tool.outputPreview === 'string' && tool.outputPreview.length > 0 ? tool.outputPreview : undefined
  const expandable = diffs.length > 0 || category === 'execute' || output !== undefined
  const [open, setOpen] = useState(tool.status === 'in_progress')
  let body: ReactNode = null
  if (open && expandable) {
    if (diffs.length > 0) body = <DiffBlock diffs={diffs} labels={diffLabels(t)} maxLines={24} />
    else if (category === 'execute') {
      body = (
        <TerminalBlock
          command={toolCommand(tool)}
          output={output}
          exitCode={exitCode}
          running={tool.status === 'in_progress'}
          maxLines={Number.POSITIVE_INFINITY}
          runStateDot={false}
          labels={terminalLabels(t)}
        />
      )
    } else if (output !== undefined) {
      body = (
        <>
          <div className={css.rawLabel}>{t('process.tool.rawOutput')}</div>
          <pre className={css.rawOutput} data-process-raw-output="">{output}</pre>
        </>
      )
    }
  }
  return (
    <div className={css.tool} data-process-tool={tool.id} data-tool-status={tool.status} data-tool-kind={category}>
      <div className={css.toolHeader}>
        <span className={css.toolDot} role="img" aria-label={statusLabel}>
          <StateDot state={toolDotState(tool.status)} size={12} />
        </span>
        <div className={css.toolHeading}>
          <div className={css.toolTitleRow}>
            <span className={css.toolTitle}>{title}</span>
            <span className={css.toolStatus}>{statusLabel}</span>
          </div>
          {summary !== undefined && summary !== title && <div className={css.toolSummary}>{summary}</div>}
          {error !== undefined && (
            <div className={css.toolError} role="alert">
              <span className={css.errorLabel}>{t('process.tool.error')}</span>
              {error}
            </div>
          )}
        </div>
        <div className={css.toolMeta}>
          {duration !== undefined && <span>{t('process.metric.duration', { value: formatDuration(duration) })}</span>}
          {exitCode !== undefined && <span>{t('process.metric.exitCode', { value: exitCode })}</span>}
        </div>
        {expandable && (
          <button type="button" className={css.toolToggle} aria-expanded={open} onClick={() => { setOpen(value => !value) }}>
            {open ? t('process.tool.hide') : t('process.tool.view')}
          </button>
        )}
      </div>
      {open && expandable && <div className={css.toolBody} data-process-tool-body={tool.id}>{body}</div>}
    </div>
  )
}

/** Expanded drawer body for the process row: header facts, context, plan and up to eight tool calls. */
export function ProcessPanelBody({ engine, t, now = Date.now() }: { readonly engine: EngineProcessStatus; readonly t: ProcessTranslate; readonly now?: number }): ReactNode {
  const name = processEngineLabel(engine)
  const active = isProcessActive(engine)
  const statusText = processStatusText(engine, t)
  const model = processModelLabel(engine)
  const mode = clean(engine.mode)
  const duration = processElapsedMs(engine, now)
  const tokens = realNumber(engine.turnTokens)
  const tools = selectProcessTools(engine.tools, 8)
  const current = tools.filter(isActiveTool)
  const recent = tools.filter(tool => !isActiveTool(tool))
  const used = realNumber(engine.contextUsed)
  const window = realNumber(engine.contextWindow)
  const contextWindow = window !== undefined && window > 0 ? window : undefined
  const contextText = formatContext(engine)
  const usedPct = used !== undefined && contextWindow !== undefined ? Math.min(100, Math.max(0, used / contextWindow * 100)) : undefined
  const plan = planSteps(engine)
  const hasChips = model !== undefined || mode !== undefined || engine.children > 0 || duration !== undefined || tokens !== undefined
  return (
    <div className={css.panel} data-process-details="process">
      <header className={css.header}>
        <div className={css.headerTop}>
          <span className={css.headerDot}><StateDot state={processDotState(engine)} size={14} /></span>
          <span className={css.headerTitle} data-process-engine="">{name}</span>
          <span className={css.headerStatus} data-process-status={active ? 'running' : 'inactive'}>{statusText}</span>
        </div>
        {hasChips && (
          <div className={css.chips}>
            {model !== undefined && <span className={css.chip}>{t('process.field.model', { value: model })}</span>}
            {mode !== undefined && <span className={css.chip}>{t('process.field.mode', { value: mode })}</span>}
            {engine.children > 0 && <span className={css.chip}>{t('process.field.children', { value: engine.children })}</span>}
            {duration !== undefined && <span className={css.chip} data-process-duration="">{t('process.metric.duration', { value: formatDuration(duration) })}</span>}
            {tokens !== undefined && <span className={css.chip} data-process-tokens="">{t('process.metric.tokens', { value: formatTokensCompact(tokens) })}</span>}
          </div>
        )}
      </header>
      {used !== undefined && contextText !== undefined && (
        <section className={css.section} data-process-context-section="">
          <div className={css.contextHeader}>
            <span className={css.sectionLabel}>{t('process.label.context')}</span>
            <span className={css.contextValue} data-process-context-value="">{contextText}</span>
          </div>
          {usedPct !== undefined && contextWindow !== undefined && (
            <div
              className={css.progress}
              role="progressbar"
              aria-label={t('process.label.context')}
              aria-valuemin={0}
              aria-valuemax={contextWindow}
              aria-valuenow={used}
              data-process-context-bar=""
            >
              <span className={css.progressFill} style={{ width: `${Math.round(usedPct * 10) / 10}%` }} />
            </div>
          )}
        </section>
      )}
      {plan.length > 0 && (
        <section className={css.section} data-process-plan-section="">
          <div className={css.sectionLabel}>{t('process.section.plan')}</div>
          <ol className={css.planList}>{plan.map((step, index) => <li key={index}>{step}</li>)}</ol>
        </section>
      )}
      <section className={css.section} data-process-tools-section="">
        {tools.length === 0 ? (
          <div className={css.emptyTools}>{t('process.tools.empty')}</div>
        ) : (
          <>
            {current.length > 0 && (
              <div className={css.toolGroup} data-process-tool-group="current">
                <div className={css.sectionLabel}>{t('process.tools.current')}</div>
                {current.map(tool => <ToolDetailRow key={tool.id} tool={tool} t={t} now={now} />)}
              </div>
            )}
            {recent.length > 0 && (
              <div className={css.toolGroup} data-process-tool-group="recent">
                <div className={css.sectionLabel}>{t('process.tools.recent')}</div>
                {recent.map(tool => <ToolDetailRow key={tool.id} tool={tool} t={t} now={now} />)}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  )
}

/** Expanded drawer body for one subagent: identity, state, duration/tokens and only the metadata the engine reported. */
export function SubagentPanelBody({ agent, t }: { readonly agent: HarnessSubagent; readonly t: ProcessTranslate }): ReactNode {
  const title = agentTitle(agent)
  const statusText = agentStatusText(agent, t)
  const role = clean(agent.role)
  const model = clean(agent.model)
  const activity = clean(agent.lastActivity)
  const source = clean(agent.parentId)
  const tokens = agentTokens(agent)
  const duration = agentDurationMs(agent)
  const background = agent.background === true
  const hasMeta = role !== undefined || model !== undefined || activity !== undefined || source !== undefined || background
  return (
    <div className={css.panel} data-process-details="agent" data-agent-id={agent.id}>
      <header className={css.header}>
        <div className={css.headerTop}>
          <span className={css.headerDot}><StateDot state={agentDotState(agent.status)} size={14} /></span>
          <span className={css.headerTitle}>{title}</span>
          <span className={css.headerStatus} data-agent-status={agent.status}>{statusText}</span>
        </div>
        {(duration !== undefined || tokens !== undefined) && (
          <div className={css.chips}>
            {duration !== undefined && <span className={css.chip} data-agent-duration="">{t('process.metric.duration', { value: formatDuration(duration) })}</span>}
            {tokens !== undefined && <span className={css.chip} data-agent-tokens="">{t('process.metric.tokens', { value: formatTokensCompact(tokens) })}</span>}
          </div>
        )}
      </header>
      {hasMeta && (
        <div className={css.metaCard} data-agent-meta="">
          {role !== undefined && <div className={css.metaLine}>{t('process.field.role', { value: role })}</div>}
          {model !== undefined && <div className={css.metaLine}>{t('process.field.model', { value: model })}</div>}
          {activity !== undefined && <div className={css.metaLine}>{t('process.field.activity', { value: activity })}</div>}
          {source !== undefined && <div className={css.metaLine}>{t('process.field.source', { value: source })}</div>}
          {background && <div className={css.metaLine}>{t('process.background')}</div>}
        </div>
      )}
    </div>
  )
}

/** Hover slot entry keyed by `harness-agents`. */
export function SubagentHoverDetails({ sessionId, itemId, observe, t }: ProcessHoverDetailsProps): ReactNode {
  const snapshot = useProcessSnapshot(observe, sessionId)
  const agent = snapshot.engine?.subagents?.find(entry => entry.id === itemId)
  if (agent === undefined) return null
  return <SubagentHoverBody agent={agent} t={t} />
}

/** Hover slot entry keyed by `harness-process`. */
export function ProcessHoverDetails({ sessionId, itemId, observe, t }: ProcessHoverDetailsProps): ReactNode {
  const snapshot = useProcessSnapshot(observe, sessionId)
  const engine = snapshot.engine
  if (engine === null || itemId !== PROCESS_ITEM_ID) return null
  return <ProcessHoverBody engine={engine} t={t} />
}

/** Expanded slot entry keyed by `harness-agents`. */
export function SubagentDetailsPanel({ sessionId, itemId, observe, t }: ProcessDetailsPanelProps): ReactNode {
  const snapshot = useProcessSnapshot(observe, sessionId)
  const agent = snapshot.engine?.subagents?.find(entry => entry.id === itemId)
  if (agent === undefined) return <div className={css.empty} data-process-empty="">{t('process.empty.detail')}</div>
  return <SubagentPanelBody agent={agent} t={t} />
}

/** Expanded slot entry keyed by `harness-process`. */
export function ProcessDetailsPanel({ sessionId, itemId, observe, t }: ProcessDetailsPanelProps): ReactNode {
  const snapshot = useProcessSnapshot(observe, sessionId)
  const engine = snapshot.engine
  if (engine === null || itemId !== PROCESS_ITEM_ID) return <div className={css.empty} data-process-empty="">{t('process.empty.detail')}</div>
  return <ProcessPanelBody engine={engine} t={t} />
}
