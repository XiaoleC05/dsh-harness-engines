/** Pure projections and formatting shared by the process activity rows and detail components. */
import type { EngineProcessStatus, EngineTool, HarnessSubagent } from '../preferences.ts';
import type { ProcessTranslate } from './process-locales.ts';
/** Non-negative finite number, or undefined for absent/invalid readings. */
export declare function realNumber(value: number | undefined): number | undefined;
/** Finite epoch timestamp, or undefined. */
export declare function validTime(value: number | undefined): number | undefined;
/** Trimmed non-empty text, or undefined. */
export declare function clean(value: string | undefined): string | undefined;
/** Visual state used with the native `StateDot` primitive. */
export type ProcessDotState = 'done' | 'warning' | 'ongoing' | 'error' | 'idle';
/** Tool categories the detail view knows how to present. */
export type ToolCategory = 'execute' | 'edit' | 'read' | 'search' | 'web' | 'generic';
/** One file change shown through the native `DiffBlock`. */
export interface ToolDiff {
    readonly path: string;
    readonly oldText: string | null;
    readonly newText: string;
}
/** Stable activity item id of the single engine process row. */
export declare const PROCESS_ITEM_ID = "process";
/** Whether a live tool call is still in flight (queued or running). */
export declare function isActiveTool(tool: EngineTool): boolean;
/** Selected live tools: active calls first, then settled calls newest-first, capped at `limit`. */
export declare function selectProcessTools(tools: readonly EngineTool[] | undefined, limit?: number): EngineTool[];
/** The most recently started active tool, when the engine reports one. */
export declare function currentProcessTool(engine: EngineProcessStatus): EngineTool | undefined;
/** Human title of a tool call, degrading through its real fields only. */
export declare function toolTitle(tool: EngineTool): string;
/** Command text for an execute call: the host-derived summary when present, else the title. */
export declare function toolCommand(tool: EngineTool): string;
/** Elapsed or settled duration of one tool call in milliseconds. */
export declare function toolDurationMs(tool: EngineTool, now?: number): number | undefined;
/** Compact duration in at most two adjacent units (`850ms`, `3.2s`, `1m 5s`, `1h 2m`, `1d 3h`). */
export declare function formatDuration(ms: number): string;
/** Compact token count matching the native panel formatting (`517`, `12.2K`, `1.2M`). */
export declare function formatTokensCompact(tokens: number): string;
/** Compact context size (`999`, `1.5K`, `200K`, `1.2M`). */
export declare function formatContextValue(value: number): string;
/** Engine display name, falling back to the engine id. */
export declare function processEngineLabel(engine: EngineProcessStatus): string;
/** Context usage text (`12K / 200K`, or `12K` without a window), only when a real used count exists. */
export declare function formatContext(engine: EngineProcessStatus): string | undefined;
/** Non-empty plan steps reported by the engine. */
export declare function planSteps(engine: EngineProcessStatus): string[];
/** Model label, including the provider when both are reported. */
export declare function processModelLabel(engine: EngineProcessStatus): string | undefined;
/** Whether the process activity item counts as running. */
export declare function isProcessActive(engine: EngineProcessStatus): boolean;
/** Dot state of the process row/detail header. */
export declare function processDotState(engine: EngineProcessStatus): ProcessDotState;
/** Total duration shown in the expanded process header: settled turn time, or elapsed turn time while busy. */
export declare function processElapsedMs(engine: EngineProcessStatus, now?: number): number | undefined;
/** Localized one-line process state for hover cards and the drawer header. */
export declare function processStatusText(engine: EngineProcessStatus, t: ProcessTranslate): string;
/** Hover description lines for a process: only real fields are listed, followed by plan steps. */
export declare function processDescription(engine: EngineProcessStatus, t: ProcessTranslate): string[];
/** Short display name of a subagent, preferring its real name and role. */
export declare function agentTitle(agent: HarnessSubagent): string;
/**
 * Child session id a subagent resolves to: the bridged `sessionId` field when
 * the host reports one, else the agent id itself. Only ids that also appear in
 * the host session list are navigable; engine-internal ids stay expand-only.
 */
export declare function childSessionIdOf(agent: HarnessSubagent): string;
/** Localized subagent status label. */
export declare function agentStatusLabel(agent: HarnessSubagent, t: ProcessTranslate): string;
/** Whether a subagent reached a settled status. */
export declare function isSettledAgent(agent: HarnessSubagent): boolean;
/** Settled duration of a subagent: adapter duration first, then finishedAt - startedAt. Running agents report none. */
export declare function agentDurationMs(agent: HarnessSubagent): number | undefined;
/** Real token count reported for a subagent. */
export declare function agentTokens(agent: HarnessSubagent): number | undefined;
/** Usage facts for a subagent: only real tokens/duration, duration only once settled. */
export declare function agentUsage(agent: HarnessSubagent): {
    readonly tokens?: number;
    readonly durationMs?: number;
} | undefined;
/** Hover status line for a subagent: localized state plus real role/background qualifiers. */
export declare function agentStatusText(agent: HarnessSubagent, t: ProcessTranslate): string;
/** Hover description lines for a subagent: only real engine/agent metadata. */
export declare function agentDescription(engine: EngineProcessStatus, agent: HarnessSubagent, t: ProcessTranslate): string[];
/** Dot state for a subagent's lifecycle status. */
export declare function agentDotState(status: HarnessSubagent['status']): ProcessDotState;
/** Localized label for one live tool status. */
export declare function toolStatusLabel(status: EngineTool['status'], t: ProcessTranslate): string;
/** Dot state for a live tool status. */
export declare function toolDotState(status: EngineTool['status']): ProcessDotState;
/** Classify a live tool by its engine tool name first, then kind, degrading to `generic`. */
export declare function toolCategory(tool: EngineTool): ToolCategory;
/**
 * Diffs carried by a live tool: declared bounded diffs first, then an optional input with path plus old/new text.
 * Missing or malformed data yields an empty list; the drawer never invents a change.
 */
export declare function extractToolDiffs(tool: EngineTool): ToolDiff[];
//# sourceMappingURL=process-details-model.d.ts.map