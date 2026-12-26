import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Hover details and expanded drawers for the external-engine process and subagent panel rows. */
import { useMemo, useState, useSyncExternalStore } from 'react';
import { DiffBlock, StateDot, TerminalBlock } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { agentDotState, agentDurationMs, agentStatusText, agentTitle, agentTokens, clean, extractToolDiffs, formatContext, formatDuration, formatTokensCompact, isActiveTool, isProcessActive, planSteps, processDotState, processElapsedMs, processEngineLabel, processModelLabel, processStatusText, PROCESS_ITEM_ID, realNumber, selectProcessTools, toolCategory, toolCommand, toolDotState, toolDurationMs, toolStatusLabel, toolTitle, } from "./process-details-model.js";
import css from './process-details.module.css';
const EMPTY_SNAPSHOT = { engine: null, status: 'idle', error: null, updatedAt: null, retrying: false };
const EMPTY_SOURCE = {
    getSnapshot: () => EMPTY_SNAPSHOT,
    subscribe: () => () => { },
    refresh: () => { },
};
function useProcessSnapshot(observe, sessionId) {
    const source = useMemo(() => {
        if (typeof observe !== 'function' || typeof sessionId !== 'string')
            return EMPTY_SOURCE;
        try {
            const candidate = observe(sessionId);
            if (candidate !== null && typeof candidate === 'object' && typeof candidate.subscribe === 'function' && typeof candidate.getSnapshot === 'function')
                return candidate;
        }
        catch {
            // Fall through to the inert source when the observer is unavailable.
        }
        return EMPTY_SOURCE;
    }, [observe, sessionId]);
    return useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
}
function terminalLabels(t) {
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
    };
}
function diffLabels(t) {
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
    };
}
function HoverToolRow({ tool, t, now }) {
    const title = toolTitle(tool);
    const summary = clean(tool.summary);
    const error = clean(tool.error);
    const duration = toolDurationMs(tool, now);
    const statusLabel = toolStatusLabel(tool.status, t);
    const exitCode = typeof tool.exitCode === 'number' && Number.isFinite(tool.exitCode) ? tool.exitCode : undefined;
    return (_jsxs("li", { className: css.hoverTool, "data-process-hover-tool": tool.id, "data-tool-status": tool.status, "data-tool-kind": toolCategory(tool), children: [_jsx("span", { className: css.toolDot, role: "img", "aria-label": statusLabel, children: _jsx(StateDot, { state: toolDotState(tool.status), size: 10 }) }), _jsxs("span", { className: css.hoverToolMain, children: [_jsx("span", { className: css.hoverToolTitle, children: title }), summary !== undefined && summary !== title && _jsx("span", { className: css.hoverToolSummary, children: summary }), error !== undefined && _jsx("span", { className: css.toolError, children: error })] }), _jsxs("span", { className: css.hoverToolMeta, children: [duration !== undefined && _jsx("span", { children: t('process.metric.duration', { value: formatDuration(duration) }) }), exitCode !== undefined && _jsx("span", { children: t('process.metric.exitCode', { value: exitCode }) })] })] }));
}
/** Compact hover body for the process row: key mode/context/plan facts plus current/recent tool calls. */
export function ProcessHoverBody({ engine, t, now = Date.now() }) {
    const tools = selectProcessTools(engine.tools, 4);
    const current = tools.filter(isActiveTool);
    const recent = tools.filter(tool => !isActiveTool(tool));
    const mode = clean(engine.mode);
    const context = formatContext(engine);
    const plan = planSteps(engine);
    if (current.length === 0 && recent.length === 0 && mode === undefined && context === undefined && plan.length === 0)
        return null;
    return (_jsxs("div", { className: css.hover, "data-process-hover": "process", children: [mode !== undefined || context !== undefined ? (_jsxs("div", { className: css.hoverMeta, children: [mode !== undefined && _jsx("span", { className: css.chip, children: t('process.field.mode', { value: mode }) }), context !== undefined && _jsx("span", { className: css.chip, "data-process-hover-context": "", children: t('process.field.context', { value: context }) })] })) : null, plan.length > 0 && (_jsxs("div", { className: css.hoverSection, "data-process-hover-plan": "", children: [_jsx("div", { className: css.sectionLabel, children: t('process.section.plan') }), _jsx("ul", { className: css.planList, children: plan.map((step, index) => _jsx("li", { children: step }, index)) })] })), current.length > 0 && (_jsxs("div", { className: css.hoverSection, "data-process-hover-group": "current", children: [_jsx("div", { className: css.sectionLabel, children: t('process.tools.current') }), _jsx("ul", { className: css.toolList, children: current.map(tool => _jsx(HoverToolRow, { tool: tool, t: t, now: now }, tool.id)) })] })), recent.length > 0 && (_jsxs("div", { className: css.hoverSection, "data-process-hover-group": "recent", children: [_jsx("div", { className: css.sectionLabel, children: t('process.tools.recent') }), _jsx("ul", { className: css.toolList, children: recent.map(tool => _jsx(HoverToolRow, { tool: tool, t: t, now: now }, tool.id)) })] }))] }));
}
/** Compact hover body for a subagent: localized state, role/model/activity/source and real usage facts. */
export function SubagentHoverBody({ agent, t }) {
    const role = clean(agent.role);
    const model = clean(agent.model);
    const activity = clean(agent.lastActivity);
    const source = clean(agent.parentId);
    const tokens = agentTokens(agent);
    const duration = agentDurationMs(agent);
    const background = agent.background === true;
    if (role === undefined && model === undefined && activity === undefined && source === undefined && !background && tokens === undefined && duration === undefined)
        return null;
    return (_jsxs("div", { className: css.hover, "data-process-hover": "agents", "data-agent-id": agent.id, children: [_jsxs("div", { className: css.hoverStatus, "data-agent-hover-status": "", children: [_jsx(StateDot, { state: agentDotState(agent.status), size: 10 }), _jsx("span", { children: agentStatusText(agent, t) })] }), _jsxs("div", { className: css.hoverMeta, children: [role !== undefined && _jsx("span", { className: css.chip, children: t('process.field.role', { value: role }) }), model !== undefined && _jsx("span", { className: css.chip, children: t('process.field.model', { value: model }) }), background && _jsx("span", { className: css.chip, children: t('process.background') }), duration !== undefined && _jsx("span", { className: css.chip, children: t('process.metric.duration', { value: formatDuration(duration) }) }), tokens !== undefined && _jsx("span", { className: css.chip, children: t('process.metric.tokens', { value: formatTokensCompact(tokens) }) })] }), activity !== undefined && _jsx("div", { className: css.hoverLine, children: t('process.field.activity', { value: activity }) }), source !== undefined && _jsx("div", { className: css.hoverLine, children: t('process.field.source', { value: source }) })] }));
}
function ToolDetailRow({ tool, t, now }) {
    const diffs = useMemo(() => extractToolDiffs(tool), [tool]);
    const category = toolCategory(tool);
    const title = toolTitle(tool);
    const summary = clean(tool.summary);
    const error = clean(tool.error);
    const duration = toolDurationMs(tool, now);
    const statusLabel = toolStatusLabel(tool.status, t);
    const exitCode = typeof tool.exitCode === 'number' && Number.isFinite(tool.exitCode) ? tool.exitCode : undefined;
    const output = typeof tool.outputPreview === 'string' && tool.outputPreview.length > 0 ? tool.outputPreview : undefined;
    const expandable = diffs.length > 0 || category === 'execute' || output !== undefined;
    const [open, setOpen] = useState(tool.status === 'in_progress');
    let body = null;
    if (open && expandable) {
        if (diffs.length > 0)
            body = _jsx(DiffBlock, { diffs: diffs, labels: diffLabels(t), maxLines: 24 });
        else if (category === 'execute') {
            body = (_jsx(TerminalBlock, { command: toolCommand(tool), output: output, exitCode: exitCode, running: tool.status === 'in_progress', maxLines: Number.POSITIVE_INFINITY, runStateDot: false, labels: terminalLabels(t) }));
        }
        else if (output !== undefined) {
            body = (_jsxs(_Fragment, { children: [_jsx("div", { className: css.rawLabel, children: t('process.tool.rawOutput') }), _jsx("pre", { className: css.rawOutput, "data-process-raw-output": "", children: output })] }));
        }
    }
    return (_jsxs("div", { className: css.tool, "data-process-tool": tool.id, "data-tool-status": tool.status, "data-tool-kind": category, children: [_jsxs("div", { className: css.toolHeader, children: [_jsx("span", { className: css.toolDot, role: "img", "aria-label": statusLabel, children: _jsx(StateDot, { state: toolDotState(tool.status), size: 12 }) }), _jsxs("div", { className: css.toolHeading, children: [_jsxs("div", { className: css.toolTitleRow, children: [_jsx("span", { className: css.toolTitle, children: title }), _jsx("span", { className: css.toolStatus, children: statusLabel })] }), summary !== undefined && summary !== title && _jsx("div", { className: css.toolSummary, children: summary }), error !== undefined && (_jsxs("div", { className: css.toolError, role: "alert", children: [_jsx("span", { className: css.errorLabel, children: t('process.tool.error') }), error] }))] }), _jsxs("div", { className: css.toolMeta, children: [duration !== undefined && _jsx("span", { children: t('process.metric.duration', { value: formatDuration(duration) }) }), exitCode !== undefined && _jsx("span", { children: t('process.metric.exitCode', { value: exitCode }) })] }), expandable && (_jsx("button", { type: "button", className: css.toolToggle, "aria-expanded": open, onClick: () => { setOpen(value => !value); }, children: open ? t('process.tool.hide') : t('process.tool.view') }))] }), open && expandable && _jsx("div", { className: css.toolBody, "data-process-tool-body": tool.id, children: body })] }));
}
/** Expanded drawer body for the process row: header facts, context, plan and up to eight tool calls. */
export function ProcessPanelBody({ engine, t, now = Date.now() }) {
    const name = processEngineLabel(engine);
    const active = isProcessActive(engine);
    const statusText = processStatusText(engine, t);
    const model = processModelLabel(engine);
    const mode = clean(engine.mode);
    const duration = processElapsedMs(engine, now);
    const tokens = realNumber(engine.turnTokens);
    const tools = selectProcessTools(engine.tools, 8);
    const current = tools.filter(isActiveTool);
    const recent = tools.filter(tool => !isActiveTool(tool));
    const used = realNumber(engine.contextUsed);
    const window = realNumber(engine.contextWindow);
    const contextWindow = window !== undefined && window > 0 ? window : undefined;
    const contextText = formatContext(engine);
    const usedPct = used !== undefined && contextWindow !== undefined ? Math.min(100, Math.max(0, used / contextWindow * 100)) : undefined;
    const plan = planSteps(engine);
    const hasChips = model !== undefined || mode !== undefined || engine.children > 0 || duration !== undefined || tokens !== undefined;
    return (_jsxs("div", { className: css.panel, "data-process-details": "process", children: [_jsxs("header", { className: css.header, children: [_jsxs("div", { className: css.headerTop, children: [_jsx("span", { className: css.headerDot, children: _jsx(StateDot, { state: processDotState(engine), size: 14 }) }), _jsx("span", { className: css.headerTitle, "data-process-engine": "", children: name }), _jsx("span", { className: css.headerStatus, "data-process-status": active ? 'running' : 'inactive', children: statusText })] }), hasChips && (_jsxs("div", { className: css.chips, children: [model !== undefined && _jsx("span", { className: css.chip, children: t('process.field.model', { value: model }) }), mode !== undefined && _jsx("span", { className: css.chip, children: t('process.field.mode', { value: mode }) }), engine.children > 0 && _jsx("span", { className: css.chip, children: t('process.field.children', { value: engine.children }) }), duration !== undefined && _jsx("span", { className: css.chip, "data-process-duration": "", children: t('process.metric.duration', { value: formatDuration(duration) }) }), tokens !== undefined && _jsx("span", { className: css.chip, "data-process-tokens": "", children: t('process.metric.tokens', { value: formatTokensCompact(tokens) }) })] }))] }), used !== undefined && contextText !== undefined && (_jsxs("section", { className: css.section, "data-process-context-section": "", children: [_jsxs("div", { className: css.contextHeader, children: [_jsx("span", { className: css.sectionLabel, children: t('process.label.context') }), _jsx("span", { className: css.contextValue, "data-process-context-value": "", children: contextText })] }), usedPct !== undefined && contextWindow !== undefined && (_jsx("div", { className: css.progress, role: "progressbar", "aria-label": t('process.label.context'), "aria-valuemin": 0, "aria-valuemax": contextWindow, "aria-valuenow": used, "data-process-context-bar": "", children: _jsx("span", { className: css.progressFill, style: { width: `${Math.round(usedPct * 10) / 10}%` } }) }))] })), plan.length > 0 && (_jsxs("section", { className: css.section, "data-process-plan-section": "", children: [_jsx("div", { className: css.sectionLabel, children: t('process.section.plan') }), _jsx("ol", { className: css.planList, children: plan.map((step, index) => _jsx("li", { children: step }, index)) })] })), _jsx("section", { className: css.section, "data-process-tools-section": "", children: tools.length === 0 ? (_jsx("div", { className: css.emptyTools, children: t('process.tools.empty') })) : (_jsxs(_Fragment, { children: [current.length > 0 && (_jsxs("div", { className: css.toolGroup, "data-process-tool-group": "current", children: [_jsx("div", { className: css.sectionLabel, children: t('process.tools.current') }), current.map(tool => _jsx(ToolDetailRow, { tool: tool, t: t, now: now }, tool.id))] })), recent.length > 0 && (_jsxs("div", { className: css.toolGroup, "data-process-tool-group": "recent", children: [_jsx("div", { className: css.sectionLabel, children: t('process.tools.recent') }), recent.map(tool => _jsx(ToolDetailRow, { tool: tool, t: t, now: now }, tool.id))] }))] })) })] }));
}
/** Expanded drawer body for one subagent: identity, state, duration/tokens and only the metadata the engine reported. */
export function SubagentPanelBody({ agent, t }) {
    const title = agentTitle(agent);
    const statusText = agentStatusText(agent, t);
    const role = clean(agent.role);
    const model = clean(agent.model);
    const activity = clean(agent.lastActivity);
    const source = clean(agent.parentId);
    const tokens = agentTokens(agent);
    const duration = agentDurationMs(agent);
    const background = agent.background === true;
    const hasMeta = role !== undefined || model !== undefined || activity !== undefined || source !== undefined || background;
    return (_jsxs("div", { className: css.panel, "data-process-details": "agent", "data-agent-id": agent.id, children: [_jsxs("header", { className: css.header, children: [_jsxs("div", { className: css.headerTop, children: [_jsx("span", { className: css.headerDot, children: _jsx(StateDot, { state: agentDotState(agent.status), size: 14 }) }), _jsx("span", { className: css.headerTitle, children: title }), _jsx("span", { className: css.headerStatus, "data-agent-status": agent.status, children: statusText })] }), (duration !== undefined || tokens !== undefined) && (_jsxs("div", { className: css.chips, children: [duration !== undefined && _jsx("span", { className: css.chip, "data-agent-duration": "", children: t('process.metric.duration', { value: formatDuration(duration) }) }), tokens !== undefined && _jsx("span", { className: css.chip, "data-agent-tokens": "", children: t('process.metric.tokens', { value: formatTokensCompact(tokens) }) })] }))] }), hasMeta && (_jsxs("div", { className: css.metaCard, "data-agent-meta": "", children: [role !== undefined && _jsx("div", { className: css.metaLine, children: t('process.field.role', { value: role }) }), model !== undefined && _jsx("div", { className: css.metaLine, children: t('process.field.model', { value: model }) }), activity !== undefined && _jsx("div", { className: css.metaLine, children: t('process.field.activity', { value: activity }) }), source !== undefined && _jsx("div", { className: css.metaLine, children: t('process.field.source', { value: source }) }), background && _jsx("div", { className: css.metaLine, children: t('process.background') })] }))] }));
}
/** Hover slot entry keyed by `harness-agents`. */
export function SubagentHoverDetails({ sessionId, itemId, observe, t }) {
    const snapshot = useProcessSnapshot(observe, sessionId);
    const agent = snapshot.engine?.subagents?.find(entry => entry.id === itemId);
    if (agent === undefined)
        return null;
    return _jsx(SubagentHoverBody, { agent: agent, t: t });
}
/** Hover slot entry keyed by `harness-process`. */
export function ProcessHoverDetails({ sessionId, itemId, observe, t }) {
    const snapshot = useProcessSnapshot(observe, sessionId);
    const engine = snapshot.engine;
    if (engine === null || itemId !== PROCESS_ITEM_ID)
        return null;
    return _jsx(ProcessHoverBody, { engine: engine, t: t });
}
/** Expanded slot entry keyed by `harness-agents`. */
export function SubagentDetailsPanel({ sessionId, itemId, observe, t }) {
    const snapshot = useProcessSnapshot(observe, sessionId);
    const agent = snapshot.engine?.subagents?.find(entry => entry.id === itemId);
    if (agent === undefined)
        return _jsx("div", { className: css.empty, "data-process-empty": "", children: t('process.empty.detail') });
    return _jsx(SubagentPanelBody, { agent: agent, t: t });
}
/** Expanded slot entry keyed by `harness-process`. */
export function ProcessDetailsPanel({ sessionId, itemId, observe, t }) {
    const snapshot = useProcessSnapshot(observe, sessionId);
    const engine = snapshot.engine;
    if (engine === null || itemId !== PROCESS_ITEM_ID)
        return _jsx("div", { className: css.empty, "data-process-empty": "", children: t('process.empty.detail') });
    return _jsx(ProcessPanelBody, { engine: engine, t: t });
}
//# sourceMappingURL=process-details.js.map