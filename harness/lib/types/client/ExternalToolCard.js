import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * Native-style card for engine-run tools mirrored through `harness_external`.
 * The compact row mirrors the host ToolRow (state, engine badge, title, one-line
 * summary, duration/exit/status); the expanded body reuses host primitives
 * (TerminalBlock, DiffBlock, ReadBlock, SearchBlock) and always exposes the raw
 * input and raw output the engine actually reported.
 */
import { useEffect, useMemo, useState } from 'react';
import { DiffBlock, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconCodeOutlineRegular, IconEditOutlineRegular, IconEyeOutlineRegular, IconGlobeOutlineRegular, IconSearchOutlineRegular, IconTerminalOutlineRegular, ReadBlock, SearchBlock, StateDot, TerminalBlock, TextShimmer, diffTotals, } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { EXTERNAL_RAW_TEXT_LIMIT, externalToolView, formatExternalDuration, } from "./external-tool-model.js";
import { externalToolLocales } from "./tool-locales.js";
import css from './ExternalToolCard.module.css';
function makeText(t) {
    return (key, params) => {
        if (typeof t === 'function') {
            try {
                const translated = t(key, params);
                if (typeof translated === 'string' && translated !== '' && translated !== key)
                    return translated;
            }
            catch {
                // A missing seat must not take the card down; use the bundled zh copy.
            }
        }
        const template = externalToolLocales.zh[key];
        if (params === undefined)
            return template;
        return template.replace(/\{(\w+)\}/gu, (match, name) => name in params ? String(params[name]) : match);
    };
}
function cx(...values) {
    return values.filter((value) => typeof value === 'string' && value !== '').join(' ');
}
function firstLine(value) {
    for (const line of value.split(/\r?\n/u)) {
        const trimmed = line.trim();
        if (trimmed !== '')
            return trimmed.length > 300 ? trimmed.slice(0, 300) + '…' : trimmed;
    }
    return '';
}
function safeWebHref(url) {
    if (url === undefined)
        return undefined;
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : undefined;
    }
    catch {
        return undefined;
    }
}
function formatKvValue(value) {
    let text;
    if (typeof value === 'string')
        text = value;
    else if (value === undefined)
        text = 'undefined';
    else {
        try {
            const result = JSON.stringify(value, null, 2);
            text = result === undefined ? String(value) : result;
        }
        catch {
            text = String(value);
        }
    }
    return text.length > 800 ? text.slice(0, 800) + '…' : text;
}
/** Live elapsed clock for a running call only; the interval is cleared on settle or unmount. */
function useRunningNow(running, startedAt) {
    const [now, setNow] = useState(() => running && startedAt !== undefined ? Date.now() : undefined);
    useEffect(() => {
        if (!running || startedAt === undefined)
            return undefined;
        setNow(Date.now());
        const timer = setInterval(() => { setNow(Date.now()); }, 500);
        return () => { clearInterval(timer); };
    }, [running, startedAt]);
    return running && startedAt !== undefined ? now : undefined;
}
function codeToolbarLabels(text) {
    return {
        codeLabel: text('tool.code.label'),
        wrapLabel: text('tool.code.wrap'),
        unwrapLabel: text('tool.code.unwrap'),
    };
}
function terminalLabels(text) {
    return {
        commandLine: (line) => text('tool.term.commandLine', { line }),
        signal: (signal) => text('tool.term.signal', { signal }),
        exitCode: (exitCode) => text('tool.term.exitCode', { code: exitCode }),
        noExitCode: text('tool.term.noExitCode'),
        running: text('tool.term.running'),
        failed: text('tool.term.failed'),
        done: text('tool.term.done'),
        copy: text('tool.copy'),
        copied: text('tool.copied'),
        noOutput: text('tool.term.noOutput'),
        collapseAria: text('tool.collapseAria'),
        collapse: text('tool.collapse'),
        expandAria: (hidden) => text('tool.expandAria', { hidden }),
        expand: (hidden) => text('tool.expandRest', { hidden }),
    };
}
function diffLabels(text) {
    return {
        ...codeToolbarLabels(text),
        copy: text('tool.copy'),
        copied: text('tool.copied'),
        collapseAria: text('tool.collapseAria'),
        collapse: text('tool.collapse'),
        expandAria: (hidden) => text('tool.expandAria', { hidden }),
        expand: (hidden) => text('tool.expandRest', { hidden }),
    };
}
function readLabels(text) {
    return {
        ...diffLabels(text),
        window: (shown, total) => text('tool.read.window', { shown, total }),
    };
}
function searchLabels(text) {
    return {
        pathsSummary: (shown, total, truncated) => text(truncated ? 'tool.search.paths.truncated' : 'tool.search.paths', { shown, total }),
        matchesSummary: (shown, total, files, truncated) => text(truncated ? 'tool.search.matches.truncated' : 'tool.search.matches', { shown, total, files }),
        copy: text('tool.copy'),
        copied: text('tool.copied'),
        noResults: text('tool.search.noResults'),
        collapseAria: text('tool.collapseAria'),
        expandAria: (hidden) => text('tool.expandAria', { hidden }),
        collapse: text('tool.collapse'),
        expand: (hidden) => text('tool.expandRest', { hidden }),
    };
}
function variantLabel(variant, text) {
    switch (variant) {
        case 'execute': return text('tool.variant.execute');
        case 'edit': return text('tool.variant.edit');
        case 'read': return text('tool.variant.read');
        case 'search': return text('tool.variant.search');
        case 'web': return text('tool.variant.web');
        default: return text('tool.variant.generic');
    }
}
function variantIcon(variant) {
    switch (variant) {
        case 'execute': return _jsx(IconTerminalOutlineRegular, { size: 14 });
        case 'edit': return _jsx(IconEditOutlineRegular, { size: 14 });
        case 'read': return _jsx(IconEyeOutlineRegular, { size: 14 });
        case 'search': return _jsx(IconSearchOutlineRegular, { size: 14 });
        case 'web': return _jsx(IconGlobeOutlineRegular, { size: 14 });
        default: return _jsx(IconCodeOutlineRegular, { size: 14 });
    }
}
function statusLabel(status, text) {
    switch (status) {
        case 'running': return text('tool.status.running');
        case 'completed': return text('tool.status.completed');
        case 'failed': return text('tool.status.failed');
        default: return text('tool.status.pending');
    }
}
function dotState(status) {
    switch (status) {
        case 'running': return 'ongoing';
        case 'completed': return 'done';
        case 'failed': return 'error';
        default: return 'idle';
    }
}
function MetaField({ label, children }) {
    return (_jsxs("div", { className: css.metaField, children: [_jsx("span", { className: css.metaFieldLabel, children: label }), _jsx("span", { className: css.metaFieldValue, children: children })] }));
}
function RawViewer({ kind, label, value, truncated, total, empty, text }) {
    const [open, setOpen] = useState(true);
    const hasValue = value !== undefined && value !== '';
    return (_jsxs("section", { className: css.rawSection, "data-raw": kind, children: [_jsxs("button", { type: "button", className: css.rawHeader, "aria-expanded": open, onClick: () => setOpen(current => !current), children: [_jsx("span", { className: css.rawChevron, "aria-hidden": "true", children: open ? '▾' : '▸' }), _jsx("span", { className: css.rawTitle, children: label }), truncated && _jsx("span", { className: css.truncatedBadge, "data-truncated-badge": true, children: text('tool.truncated') })] }), open && (hasValue
                ? _jsx("pre", { className: css.rawText, "data-raw-content": kind, children: value })
                : _jsx("div", { className: css.empty, "data-raw-empty": kind, children: empty })), open && truncated && (_jsx("div", { className: css.truncatedHint, "data-truncated-hint": true, children: text('tool.truncatedHint', { max: EXTERNAL_RAW_TEXT_LIMIT, total: total ?? value?.length ?? 0 }) }))] }));
}
function SearchBody({ search, text }) {
    const labels = searchLabels(text);
    if (search.kind === 'matches') {
        return (_jsx(SearchBlock, { kind: "matches", files: search.files, total: search.total, truncated: false, labels: labels, maxLines: 24, className: css.block }));
    }
    return (_jsx(SearchBlock, { kind: "paths", paths: search.paths, total: search.total, truncated: false, labels: labels, maxLines: 24, className: css.block }));
}
function GenericBody({ view, text }) {
    const entries = view.inputRecord === undefined ? [] : Object.entries(view.inputRecord);
    const primitiveInput = view.hasInput && view.inputRecord === undefined ? formatKvValue(view.input) : undefined;
    return (_jsxs("div", { className: css.genericBody, "data-generic-body": "", children: [_jsxs("section", { className: css.genericSection, children: [_jsx("div", { className: css.sectionTitle, children: text('tool.generic.input') }), entries.length > 0 && (_jsx("dl", { className: css.kv, "data-kv": true, children: entries.map(([key, value]) => (_jsxs("div", { className: css.kvRow, children: [_jsx("dt", { className: css.kvKey, children: key }), _jsx("dd", { className: css.kvValue, children: _jsx("pre", { className: css.kvPre, children: formatKvValue(value) }) })] }, key))) })), entries.length === 0 && primitiveInput !== undefined && (_jsx("pre", { className: css.kvPre, "data-primitive-input": true, children: primitiveInput })), entries.length === 0 && primitiveInput === undefined && (_jsx("div", { className: css.empty, "data-generic-empty": "", children: text('tool.detail.empty') }))] }), _jsxs("section", { className: css.genericSection, children: [_jsx("div", { className: css.sectionTitle, children: text('tool.generic.output') }), view.output !== undefined
                        ? _jsx("pre", { className: css.outputPre, "data-output-text": "", children: view.output })
                        : _jsx("div", { className: css.empty, "data-generic-no-output": "", children: text('tool.noOutput') })] })] }));
}
function VariantBody({ view, text }) {
    switch (view.variant) {
        case 'execute': {
            const command = view.command ?? view.title ?? view.action;
            return (_jsx("div", { className: css.variantBody, "data-variant-body": "execute", children: _jsx(TerminalBlock, { command: command, cwd: view.cwd, output: view.output, exitCode: view.exitCode, signal: view.signal, running: view.running, runStateDot: false, maxLines: 24, labels: terminalLabels(text), className: css.terminal }) }));
        }
        case 'edit': {
            if (view.diffs.length === 0) {
                return (_jsxs("div", { className: css.variantBody, "data-variant-body": "edit", children: [_jsx("div", { className: css.empty, "data-edit-empty": "", children: text('tool.edit.noDiff') }), view.output !== undefined && _jsx("pre", { className: css.outputPre, "data-output-text": "", children: view.output })] }));
            }
            return (_jsx("div", { className: css.variantBody, "data-variant-body": "edit", children: _jsx(DiffBlock, { diffs: view.diffs, labels: diffLabels(text), maxLines: 24, className: css.block }) }));
        }
        case 'read': {
            const label = view.path ?? view.locations[0]?.path;
            return (_jsxs("div", { className: css.variantBody, "data-variant-body": "read", children: [(view.path !== undefined || view.locations.length > 0) && (_jsxs("div", { className: css.metaRow, children: [view.path !== undefined && _jsx(MetaField, { label: text('tool.field.path'), children: view.path }), view.locations.length > 0 && (_jsx(MetaField, { label: text('tool.field.locations'), children: view.locations.map(location => location.line !== undefined ? location.path + ':' + String(location.line) : location.path).join(', ') }))] })), view.readLines.length > 0
                        ? _jsx(ReadBlock, { label: label, lines: view.readLines, totalLines: view.readTotalLines !== undefined && view.readTotalLines >= view.readLines.length ? view.readTotalLines : view.readLines.length, labels: readLabels(text), maxLines: 24, className: css.block })
                        : _jsx("div", { className: css.empty, "data-read-empty": "", children: text('tool.noReturn') })] }));
        }
        case 'search': {
            return (_jsxs("div", { className: css.variantBody, "data-variant-body": "search", children: [(view.pattern !== undefined || view.query !== undefined || view.path !== undefined) && (_jsxs("div", { className: css.metaRow, children: [view.pattern !== undefined && _jsx(MetaField, { label: text('tool.field.pattern'), children: view.pattern }), view.query !== undefined && view.query !== view.pattern && _jsx(MetaField, { label: text('tool.field.query'), children: view.query }), view.path !== undefined && _jsx(MetaField, { label: text('tool.field.path'), children: view.path })] })), view.search !== undefined
                        ? _jsx(SearchBody, { search: view.search, text: text })
                        : view.output !== undefined
                            ? _jsx("pre", { className: css.outputPre, "data-output-text": "", children: view.output })
                            : _jsx("div", { className: css.empty, "data-search-empty": "", children: text('tool.noOutput') })] }));
        }
        case 'web': {
            const href = safeWebHref(view.url);
            return (_jsx("div", { className: css.variantBody, "data-variant-body": "web", children: _jsxs("div", { className: css.webCard, "data-web-card": "", children: [(view.url !== undefined || view.query !== undefined || view.webTitle !== undefined) && (_jsxs("div", { className: css.webHeader, children: [view.webTitle !== undefined && _jsx("div", { className: css.webTitle, children: view.webTitle }), view.url !== undefined && (href !== undefined
                                    ? _jsx("a", { className: css.webUrl, href: href, target: "_blank", rel: "noopener noreferrer", children: view.url })
                                    : _jsx("span", { className: css.webUrl, children: view.url })), view.query !== undefined && (_jsx(MetaField, { label: text('tool.field.query'), children: view.query }))] })), view.output !== undefined
                            ? _jsx("pre", { className: css.outputPre, "data-web-output": "", children: view.output })
                            : _jsx("div", { className: css.empty, "data-web-empty": "", children: text('tool.web.noContent') })] }) }));
        }
        default:
            return _jsx(GenericBody, { view: view, text: text });
    }
}
/**
 * Render one external tool call in native-style compact/expanded form.
 * @param props - keyed toolview props supplied by the host slot renderer.
 * @returns the tool card.
 */
export function ExternalToolCard(props) {
    const { phase, block, t } = props;
    const text = useMemo(() => makeText(t), [t]);
    const baseView = useMemo(() => externalToolView(phase, block, undefined), [phase, block]);
    const now = useRunningNow(baseView.running, baseView.startedAt);
    const view = useMemo(() => now === undefined ? baseView : externalToolView(phase, block, now), [baseView, phase, block, now]);
    const [open, setOpen] = useState(false);
    const label = variantLabel(view.variant, text);
    const title = view.title !== '' ? view.title : label;
    const engineBadge = view.engineLabel ?? (view.engine !== '' ? view.engine : text('tool.engine.unknown'));
    const errorSummary = view.failed && view.error !== undefined ? firstLine(view.error) : '';
    const summaryCandidate = errorSummary !== '' ? errorSummary : view.summary;
    const summary = summaryCandidate !== title ? summaryCandidate : '';
    const duration = view.durationMs === undefined ? undefined : formatExternalDuration(view.durationMs);
    const diffStat = view.variant === 'edit' && view.diffs.length > 0 ? diffTotals(view.diffs) : undefined;
    const rowTitle = title + ' ' + engineBadge;
    return (_jsxs("div", { className: css.root, "data-external-card": "", "data-variant": view.variant, "data-status": view.status, children: [_jsxs("button", { type: "button", className: css.row, "aria-expanded": open, title: text('tool.toggleAria', { title: rowTitle }), onClick: () => setOpen(current => !current), "data-external-tool": "harness_external", "data-engine": view.engine !== '' ? view.engine : 'unknown', "data-open": open ? '' : undefined, children: [_jsx("span", { className: css.statusIcon, "aria-hidden": "true", children: _jsx(StateDot, { state: dotState(view.status) }) }), _jsx("span", { className: css.engineBadge, "data-engine-badge": "", children: engineBadge }), _jsx("span", { className: css.variantIcon, "aria-hidden": "true", children: variantIcon(view.variant) }), _jsx("span", { className: css.title, "data-tool-title": "", children: title }), summary !== '' && (_jsxs(_Fragment, { children: [_jsx("span", { className: css.sep, "aria-hidden": "true" }), _jsx("span", { className: cx(css.summary, errorSummary !== '' && css.errorSummary), "data-summary": "", children: view.running ? _jsx(TextShimmer, { active: true, children: summary }) : summary })] })), _jsx("span", { className: css.spacer }), _jsxs("span", { className: css.metaCluster, children: [diffStat !== undefined && (_jsxs("span", { className: css.diffStat, "data-diff-stat": "", "aria-label": text('tool.diff.added', { n: diffStat.added }) + ', ' + text('tool.diff.removed', { n: diffStat.removed }), children: [_jsxs("span", { className: css.diffAdded, children: ["+", diffStat.added] }), _jsxs("span", { className: css.diffRemoved, children: ["-", diffStat.removed] })] })), duration !== undefined && (_jsx("span", { className: css.metaItem, "data-duration": "", children: text('tool.duration', { duration }) })), view.exitCode !== undefined && (_jsx("span", { className: cx(css.metaItem, view.exitCode !== 0 && css.metaError), "data-exit-code": view.exitCode, children: text('tool.exitCode', { code: view.exitCode }) })), view.signal !== undefined && (_jsx("span", { className: cx(css.metaItem, css.metaError), "data-signal": "", children: text('tool.signal', { signal: view.signal }) })), _jsx("span", { className: cx(css.status, css['status_' + view.status]), "data-status-label": "", children: statusLabel(view.status, text) }), _jsx("span", { className: css.chevron, "aria-hidden": "true", children: open ? _jsx(IconChevronDownOutlineRegular, { size: 14 }) : _jsx(IconChevronRightOutlineRegular, { size: 14 }) })] })] }), open && (_jsxs("div", { className: css.body, "data-external-body": "", children: [view.failed && view.error !== undefined && (_jsxs("div", { className: css.errorBanner, role: "alert", "data-error-summary": "", children: [_jsx("span", { className: css.errorLabel, children: text('tool.error') }), _jsx("pre", { className: css.errorText, children: view.error })] })), _jsx(VariantBody, { view: view, text: text }), _jsxs("div", { className: css.rawGrid, children: [_jsx(RawViewer, { kind: "input", label: text('tool.rawInput'), value: view.rawInputText, truncated: view.inputTruncated, total: view.inputLength, empty: text('tool.noInput'), text: text }), _jsx(RawViewer, { kind: "output", label: text('tool.rawOutput'), value: view.rawOutputText, truncated: view.outputTruncated, total: view.outputLength, empty: text('tool.noOutput'), text: text })] })] }))] }));
}
//# sourceMappingURL=ExternalToolCard.js.map