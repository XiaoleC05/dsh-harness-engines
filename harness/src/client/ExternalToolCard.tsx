/**
 * Native-style card for engine-run tools mirrored through `harness_external`.
 * The compact row mirrors the host ToolRow (state, engine badge, title, one-line
 * summary, duration/exit/status); the expanded body reuses host primitives
 * (TerminalBlock, DiffBlock, ReadBlock, SearchBlock) and always exposes the raw
 * input and raw output the engine actually reported.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  DiffBlock, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconCodeOutlineRegular,
  IconEditOutlineRegular, IconEyeOutlineRegular, IconGlobeOutlineRegular, IconSearchOutlineRegular,
  IconTerminalOutlineRegular, ReadBlock, SearchBlock, StateDot, TerminalBlock, TextShimmer, diffTotals,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  EXTERNAL_RAW_TEXT_LIMIT, externalToolView, formatExternalDuration,
  type ExternalToolSearchResult, type ExternalToolView,
} from './external-tool-model.ts'
import { externalToolLocales, type ExternalToolLocaleKey } from './tool-locales.ts'
import css from './ExternalToolCard.module.css'

/** Translator seat compatible with the host locale `t` (unknown keys fall back to the key). */
export type ExternalToolTranslate = (key: string, params?: Record<string, unknown>) => string

/**
 * Slot props the host supplies to keyed toolviews. Everything beyond the fields
 * this card reads is accepted and ignored so older/newer host props never break
 * rendering; `t` is optional here so direct rendering in tests still works.
 */
export interface ExternalToolCardProps {
  phase?: unknown
  block?: unknown
  t?: ExternalToolTranslate | undefined
  toolName?: unknown
  callId?: unknown
  cwd?: unknown
  home?: unknown
  useDisclosure?: unknown
  openFile?: unknown
  loadImage?: unknown
  inspect?: unknown
  sessionId?: unknown
  [key: string]: unknown
}

type TextFn = (key: ExternalToolLocaleKey, params?: Record<string, unknown>) => string

function makeText(t: ExternalToolTranslate | undefined): TextFn {
  return (key, params) => {
    if (typeof t === 'function') {
      try {
        const translated = t(key, params)
        if (typeof translated === 'string' && translated !== '' && translated !== key) return translated
      } catch {
        // A missing seat must not take the card down; use the bundled zh copy.
      }
    }
    const template: string = externalToolLocales.zh[key]
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/gu, (match, name: string) => name in params ? String(params[name]) : match)
  }
}

function cx(...values: readonly (string | false | undefined)[]): string {
  return values.filter((value): value is string => typeof value === 'string' && value !== '').join(' ')
}

function firstLine(value: string): string {
  for (const line of value.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed.length > 300 ? trimmed.slice(0, 300) + '…' : trimmed
  }
  return ''
}

function safeWebHref(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : undefined
  } catch {
    return undefined
  }
}

function formatKvValue(value: unknown): string {
  let text: string
  if (typeof value === 'string') text = value
  else if (value === undefined) text = 'undefined'
  else {
    try {
      const result = JSON.stringify(value, null, 2)
      text = result === undefined ? String(value) : result
    } catch {
      text = String(value)
    }
  }
  return text.length > 800 ? text.slice(0, 800) + '…' : text
}

/** Live elapsed clock for a running call only; the interval is cleared on settle or unmount. */
function useRunningNow(running: boolean, startedAt: number | undefined): number | undefined {
  const [now, setNow] = useState<number | undefined>(() => running && startedAt !== undefined ? Date.now() : undefined)
  useEffect(() => {
    if (!running || startedAt === undefined) return undefined
    setNow(Date.now())
    const timer = setInterval(() => { setNow(Date.now()) }, 500)
    return () => { clearInterval(timer) }
  }, [running, startedAt])
  return running && startedAt !== undefined ? now : undefined
}

function codeToolbarLabels(text: TextFn) {
  return {
    codeLabel: text('tool.code.label'),
    wrapLabel: text('tool.code.wrap'),
    unwrapLabel: text('tool.code.unwrap'),
  }
}

function terminalLabels(text: TextFn) {
  return {
    commandLine: (line: number) => text('tool.term.commandLine', { line }),
    signal: (signal: string) => text('tool.term.signal', { signal }),
    exitCode: (exitCode: number) => text('tool.term.exitCode', { code: exitCode }),
    noExitCode: text('tool.term.noExitCode'),
    running: text('tool.term.running'),
    failed: text('tool.term.failed'),
    done: text('tool.term.done'),
    copy: text('tool.copy'),
    copied: text('tool.copied'),
    noOutput: text('tool.term.noOutput'),
    collapseAria: text('tool.collapseAria'),
    collapse: text('tool.collapse'),
    expandAria: (hidden: number) => text('tool.expandAria', { hidden }),
    expand: (hidden: number) => text('tool.expandRest', { hidden }),
  }
}

function diffLabels(text: TextFn) {
  return {
    ...codeToolbarLabels(text),
    copy: text('tool.copy'),
    copied: text('tool.copied'),
    collapseAria: text('tool.collapseAria'),
    collapse: text('tool.collapse'),
    expandAria: (hidden: number) => text('tool.expandAria', { hidden }),
    expand: (hidden: number) => text('tool.expandRest', { hidden }),
  }
}

function readLabels(text: TextFn) {
  return {
    ...diffLabels(text),
    window: (shown: number, total: number) => text('tool.read.window', { shown, total }),
  }
}

function searchLabels(text: TextFn) {
  return {
    pathsSummary: (shown: number, total: number, truncated: boolean) =>
      text(truncated ? 'tool.search.paths.truncated' : 'tool.search.paths', { shown, total }),
    matchesSummary: (shown: number, total: number, files: number, truncated: boolean) =>
      text(truncated ? 'tool.search.matches.truncated' : 'tool.search.matches', { shown, total, files }),
    copy: text('tool.copy'),
    copied: text('tool.copied'),
    noResults: text('tool.search.noResults'),
    collapseAria: text('tool.collapseAria'),
    expandAria: (hidden: number) => text('tool.expandAria', { hidden }),
    collapse: text('tool.collapse'),
    expand: (hidden: number) => text('tool.expandRest', { hidden }),
  }
}

function variantLabel(variant: ExternalToolView['variant'], text: TextFn): string {
  switch (variant) {
    case 'execute': return text('tool.variant.execute')
    case 'edit': return text('tool.variant.edit')
    case 'read': return text('tool.variant.read')
    case 'search': return text('tool.variant.search')
    case 'web': return text('tool.variant.web')
    default: return text('tool.variant.generic')
  }
}

function variantIcon(variant: ExternalToolView['variant']): ReactNode {
  switch (variant) {
    case 'execute': return <IconTerminalOutlineRegular size={14} />
    case 'edit': return <IconEditOutlineRegular size={14} />
    case 'read': return <IconEyeOutlineRegular size={14} />
    case 'search': return <IconSearchOutlineRegular size={14} />
    case 'web': return <IconGlobeOutlineRegular size={14} />
    default: return <IconCodeOutlineRegular size={14} />
  }
}

function statusLabel(status: ExternalToolView['status'], text: TextFn): string {
  switch (status) {
    case 'running': return text('tool.status.running')
    case 'completed': return text('tool.status.completed')
    case 'failed': return text('tool.status.failed')
    default: return text('tool.status.pending')
  }
}

function dotState(status: ExternalToolView['status']): StateDotState {
  switch (status) {
    case 'running': return 'ongoing'
    case 'completed': return 'done'
    case 'failed': return 'error'
    default: return 'idle'
  }
}

function MetaField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={css.metaField}>
      <span className={css.metaFieldLabel}>{label}</span>
      <span className={css.metaFieldValue}>{children}</span>
    </div>
  )
}

function RawViewer({ kind, label, value, truncated, total, empty, text }: {
  kind: 'input' | 'output'
  label: string
  value: string | undefined
  truncated: boolean
  total: number | undefined
  empty: string
  text: TextFn
}) {
  const [open, setOpen] = useState(true)
  const hasValue = value !== undefined && value !== ''
  return (
    <section className={css.rawSection} data-raw={kind}>
      <button type="button" className={css.rawHeader} aria-expanded={open} onClick={() => setOpen(current => !current)}>
        <span className={css.rawChevron} aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span className={css.rawTitle}>{label}</span>
        {truncated && <span className={css.truncatedBadge} data-truncated-badge>{text('tool.truncated')}</span>}
      </button>
      {open && (hasValue
        ? <pre className={css.rawText} data-raw-content={kind}>{value}</pre>
        : <div className={css.empty} data-raw-empty={kind}>{empty}</div>)}
      {open && truncated && (
        <div className={css.truncatedHint} data-truncated-hint>
          {text('tool.truncatedHint', { max: EXTERNAL_RAW_TEXT_LIMIT, total: total ?? value?.length ?? 0 })}
        </div>
      )}
    </section>
  )
}

function SearchBody({ search, text }: { search: ExternalToolSearchResult; text: TextFn }) {
  const labels = searchLabels(text)
  if (search.kind === 'matches') {
    return (
      <SearchBlock
        kind="matches"
        files={search.files}
        total={search.total}
        truncated={false}
        labels={labels}
        maxLines={24}
        className={css.block}
      />
    )
  }
  return (
    <SearchBlock
      kind="paths"
      paths={search.paths}
      total={search.total}
      truncated={false}
      labels={labels}
      maxLines={24}
      className={css.block}
    />
  )
}

function GenericBody({ view, text }: { view: ExternalToolView; text: TextFn }) {
  const entries = view.inputRecord === undefined ? [] : Object.entries(view.inputRecord)
  const primitiveInput = view.hasInput && view.inputRecord === undefined ? formatKvValue(view.input) : undefined
  return (
    <div className={css.genericBody} data-generic-body="">
      <section className={css.genericSection}>
        <div className={css.sectionTitle}>{text('tool.generic.input')}</div>
        {entries.length > 0 && (
          <dl className={css.kv} data-kv>
            {entries.map(([key, value]) => (
              <div className={css.kvRow} key={key}>
                <dt className={css.kvKey}>{key}</dt>
                <dd className={css.kvValue}><pre className={css.kvPre}>{formatKvValue(value)}</pre></dd>
              </div>
            ))}
          </dl>
        )}
        {entries.length === 0 && primitiveInput !== undefined && (
          <pre className={css.kvPre} data-primitive-input>{primitiveInput}</pre>
        )}
        {entries.length === 0 && primitiveInput === undefined && (
          <div className={css.empty} data-generic-empty="">{text('tool.detail.empty')}</div>
        )}
      </section>
      <section className={css.genericSection}>
        <div className={css.sectionTitle}>{text('tool.generic.output')}</div>
        {view.output !== undefined
          ? <pre className={css.outputPre} data-output-text="">{view.output}</pre>
          : <div className={css.empty} data-generic-no-output="">{text('tool.noOutput')}</div>}
      </section>
    </div>
  )
}

function VariantBody({ view, text }: { view: ExternalToolView; text: TextFn }) {
  switch (view.variant) {
    case 'execute': {
      const command = view.command ?? view.title ?? view.action
      return (
        <div className={css.variantBody} data-variant-body="execute">
          <TerminalBlock
            command={command}
            cwd={view.cwd}
            output={view.output}
            exitCode={view.exitCode}
            signal={view.signal}
            running={view.running}
            runStateDot={false}
            maxLines={24}
            labels={terminalLabels(text)}
            className={css.terminal}
          />
        </div>
      )
    }
    case 'edit': {
      if (view.diffs.length === 0) {
        return (
          <div className={css.variantBody} data-variant-body="edit">
            <div className={css.empty} data-edit-empty="">{text('tool.edit.noDiff')}</div>
            {view.output !== undefined && <pre className={css.outputPre} data-output-text="">{view.output}</pre>}
          </div>
        )
      }
      return (
        <div className={css.variantBody} data-variant-body="edit">
          <DiffBlock diffs={view.diffs} labels={diffLabels(text)} maxLines={24} className={css.block} />
        </div>
      )
    }
    case 'read': {
      const label = view.path ?? view.locations[0]?.path
      return (
        <div className={css.variantBody} data-variant-body="read">
          {(view.path !== undefined || view.locations.length > 0) && (
            <div className={css.metaRow}>
              {view.path !== undefined && <MetaField label={text('tool.field.path')}>{view.path}</MetaField>}
              {view.locations.length > 0 && (
                <MetaField label={text('tool.field.locations')}>
                  {view.locations.map(location => location.line !== undefined ? location.path + ':' + String(location.line) : location.path).join(', ')}
                </MetaField>
              )}
            </div>
          )}
          {view.readLines.length > 0
            ? <ReadBlock label={label} lines={view.readLines} totalLines={view.readTotalLines !== undefined && view.readTotalLines >= view.readLines.length ? view.readTotalLines : view.readLines.length} labels={readLabels(text)} maxLines={24} className={css.block} />
            : <div className={css.empty} data-read-empty="">{text('tool.noReturn')}</div>}
        </div>
      )
    }
    case 'search': {
      return (
        <div className={css.variantBody} data-variant-body="search">
          {(view.pattern !== undefined || view.query !== undefined || view.path !== undefined) && (
            <div className={css.metaRow}>
              {view.pattern !== undefined && <MetaField label={text('tool.field.pattern')}>{view.pattern}</MetaField>}
              {view.query !== undefined && view.query !== view.pattern && <MetaField label={text('tool.field.query')}>{view.query}</MetaField>}
              {view.path !== undefined && <MetaField label={text('tool.field.path')}>{view.path}</MetaField>}
            </div>
          )}
          {view.search !== undefined
            ? <SearchBody search={view.search} text={text} />
            : view.output !== undefined
              ? <pre className={css.outputPre} data-output-text="">{view.output}</pre>
              : <div className={css.empty} data-search-empty="">{text('tool.noOutput')}</div>}
        </div>
      )
    }
    case 'web': {
      const href = safeWebHref(view.url)
      return (
        <div className={css.variantBody} data-variant-body="web">
          <div className={css.webCard} data-web-card="">
            {(view.url !== undefined || view.query !== undefined || view.webTitle !== undefined) && (
              <div className={css.webHeader}>
                {view.webTitle !== undefined && <div className={css.webTitle}>{view.webTitle}</div>}
                {view.url !== undefined && (href !== undefined
                  ? <a className={css.webUrl} href={href} target="_blank" rel="noopener noreferrer">{view.url}</a>
                  : <span className={css.webUrl}>{view.url}</span>)}
                {view.query !== undefined && (
                  <MetaField label={text('tool.field.query')}>{view.query}</MetaField>
                )}
              </div>
            )}
            {view.output !== undefined
              ? <pre className={css.outputPre} data-web-output="">{view.output}</pre>
              : <div className={css.empty} data-web-empty="">{text('tool.web.noContent')}</div>}
          </div>
        </div>
      )
    }
    default:
      return <GenericBody view={view} text={text} />
  }
}

/**
 * Render one external tool call in native-style compact/expanded form.
 * @param props - keyed toolview props supplied by the host slot renderer.
 * @returns the tool card.
 */
export function ExternalToolCard(props: ExternalToolCardProps) {
  const { phase, block, t } = props
  const text = useMemo(() => makeText(t), [t])
  const baseView = useMemo(() => externalToolView(phase, block, undefined), [phase, block])
  const now = useRunningNow(baseView.running, baseView.startedAt)
  const view = useMemo(() => now === undefined ? baseView : externalToolView(phase, block, now), [baseView, phase, block, now])
  const [open, setOpen] = useState(false)

  const label = variantLabel(view.variant, text)
  const title = view.title !== '' ? view.title : label
  const engineBadge = view.engineLabel ?? (view.engine !== '' ? view.engine : text('tool.engine.unknown'))
  const errorSummary = view.failed && view.error !== undefined ? firstLine(view.error) : ''
  const summaryCandidate = errorSummary !== '' ? errorSummary : view.summary
  const summary = summaryCandidate !== title ? summaryCandidate : ''
  const duration = view.durationMs === undefined ? undefined : formatExternalDuration(view.durationMs)
  const diffStat = view.variant === 'edit' && view.diffs.length > 0 ? diffTotals(view.diffs) : undefined
  const rowTitle = title + ' ' + engineBadge

  return (
    <div className={css.root} data-external-card="" data-variant={view.variant} data-status={view.status}>
      <button
        type="button"
        className={css.row}
        aria-expanded={open}
        title={text('tool.toggleAria', { title: rowTitle })}
        onClick={() => setOpen(current => !current)}
        data-external-tool="harness_external"
        data-engine={view.engine !== '' ? view.engine : 'unknown'}
        data-open={open ? '' : undefined}
      >
        <span className={css.statusIcon} aria-hidden="true"><StateDot state={dotState(view.status)} /></span>
        <span className={css.engineBadge} data-engine-badge="">{engineBadge}</span>
        <span className={css.variantIcon} aria-hidden="true">{variantIcon(view.variant)}</span>
        <span className={css.title} data-tool-title="">{title}</span>
        {summary !== '' && (
          <>
            <span className={css.sep} aria-hidden="true" />
            <span className={cx(css.summary, errorSummary !== '' && css.errorSummary)} data-summary="">
              {view.running ? <TextShimmer active>{summary}</TextShimmer> : summary}
            </span>
          </>
        )}
        <span className={css.spacer} />
        <span className={css.metaCluster}>
          {diffStat !== undefined && (
            <span className={css.diffStat} data-diff-stat="" aria-label={text('tool.diff.added', { n: diffStat.added }) + ', ' + text('tool.diff.removed', { n: diffStat.removed })}>
              <span className={css.diffAdded}>+{diffStat.added}</span>
              <span className={css.diffRemoved}>-{diffStat.removed}</span>
            </span>
          )}
          {duration !== undefined && (
            <span className={css.metaItem} data-duration="">{text('tool.duration', { duration })}</span>
          )}
          {view.exitCode !== undefined && (
            <span className={cx(css.metaItem, view.exitCode !== 0 && css.metaError)} data-exit-code={view.exitCode}>
              {text('tool.exitCode', { code: view.exitCode })}
            </span>
          )}
          {view.signal !== undefined && (
            <span className={cx(css.metaItem, css.metaError)} data-signal="">{text('tool.signal', { signal: view.signal })}</span>
          )}
          <span className={cx(css.status, css['status_' + view.status])} data-status-label="">
            {statusLabel(view.status, text)}
          </span>
          <span className={css.chevron} aria-hidden="true">
            {open ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronRightOutlineRegular size={14} />}
          </span>
        </span>
      </button>
      {open && (
        <div className={css.body} data-external-body="">
          {view.failed && view.error !== undefined && (
            <div className={css.errorBanner} role="alert" data-error-summary="">
              <span className={css.errorLabel}>{text('tool.error')}</span>
              <pre className={css.errorText}>{view.error}</pre>
            </div>
          )}
          <VariantBody view={view} text={text} />
          <div className={css.rawGrid}>
            <RawViewer
              kind="input"
              label={text('tool.rawInput')}
              value={view.rawInputText}
              truncated={view.inputTruncated}
              total={view.inputLength}
              empty={text('tool.noInput')}
              text={text}
            />
            <RawViewer
              kind="output"
              label={text('tool.rawOutput')}
              value={view.rawOutputText}
              truncated={view.outputTruncated}
              total={view.outputLength}
              empty={text('tool.noOutput')}
              text={text}
            />
          </div>
        </div>
      )}
    </div>
  )
}
