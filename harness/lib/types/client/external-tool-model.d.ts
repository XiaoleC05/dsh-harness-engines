/**
 * Pure display model for engine-run tools mirrored through the synthetic
 * `harness_external` call. No React, DOM, or Node runtime is touched here:
 * every reader is total and a malformed or legacy block degrades to a generic,
 * honest card instead of throwing.
 */
/** Maximum characters kept in each raw input/output viewer; longer text is clipped with a marker. */
export declare const EXTERNAL_RAW_TEXT_LIMIT = 12000;
export type ExternalToolVariant = 'execute' | 'edit' | 'read' | 'search' | 'web' | 'generic';
export type ExternalToolStatus = 'pending' | 'running' | 'completed' | 'failed';
export type ExternalToolStage = 'preparing' | 'start' | 'result';
/** One rendered file change. Mirrors the host DiffHunk shape without importing it. */
export interface ExternalToolDiff {
    path: string;
    oldText: string | null;
    newText: string;
}
export interface ExternalToolLocation {
    path: string;
    line: number | undefined;
}
export interface ExternalToolReadLine {
    number: number;
    text: string;
}
export interface ExternalToolSearchMatch {
    lineNumber: number;
    line: string;
}
export interface ExternalToolSearchFile {
    path: string;
    matches: ExternalToolSearchMatch[];
}
export interface ExternalToolSearchResult {
    kind: 'matches' | 'paths';
    files: ExternalToolSearchFile[];
    paths: string[];
    total: number;
    /** Displayable result text the structure was derived from. */
    text: string;
}
/** Display facts extracted from a toolview phase/block pair. */
export interface ExternalToolView {
    stage: ExternalToolStage;
    variant: ExternalToolVariant;
    /** Engine-issued tool name when available; falls back to the recorded wire/synthetic name. */
    toolName: string;
    /** Human action/title recorded in the synthetic arguments. */
    action: string;
    /** Best human title to show beside the engine badge. */
    title: string;
    engine: string;
    engineName: string | undefined;
    /** Codex / Claude Code / ACP / Pi / engineName / raw engine id, or undefined when unknown. */
    engineLabel: string | undefined;
    kind: string;
    description: string | undefined;
    input: unknown;
    hasInput: boolean;
    /** Structured key/value view of the input (synthetic arguments when the engine sent none). */
    inputRecord: Record<string, unknown> | undefined;
    output: string | undefined;
    structuredOutput: unknown;
    rawInputText: string | undefined;
    rawOutputText: string | undefined;
    inputTruncated: boolean;
    outputTruncated: boolean;
    inputLength: number | undefined;
    outputLength: number | undefined;
    exitCode: number | undefined;
    signal: string | undefined;
    diffs: ExternalToolDiff[];
    locations: ExternalToolLocation[];
    error: string | undefined;
    status: ExternalToolStatus;
    running: boolean;
    failed: boolean;
    completed: boolean;
    pending: boolean;
    startedAt: number | undefined;
    finishedAt: number | undefined;
    durationMs: number | undefined;
    now: number | undefined;
    command: string | undefined;
    cwd: string | undefined;
    path: string | undefined;
    pattern: string | undefined;
    query: string | undefined;
    url: string | undefined;
    webTitle: string | undefined;
    /** Single-line row summary (command / path / pattern / url / description). */
    summary: string;
    readLines: ExternalToolReadLine[];
    /** Exact file line count reported by the engine for Read results, when available. */
    readTotalLines: number | undefined;
    search: ExternalToolSearchResult | undefined;
}
/** Format a measured duration; sub-second uses ms, minutes get `m ss`. */
export declare function formatExternalDuration(ms: number): string;
/** Inputs used to classify one external tool call. */
export interface ExternalToolClassifyInput {
    readonly name?: string | undefined;
    readonly kind?: string | undefined;
    readonly action?: string | undefined;
    readonly hasDiffs?: boolean | undefined;
}
/**
 * Decide which native-style body an external tool call deserves.
 * Unknown tools stay generic; only explicit diffs or a recognized edit/write family becomes edit.
 */
export declare function classifyExternalTool(input: ExternalToolClassifyInput): ExternalToolVariant;
/** Resolve a display badge for an engine id / engine name without inventing an identity. */
export declare function engineLabelFor(engine: string | undefined, engineName: string | undefined): string | undefined;
/**
 * Build the complete display view for one toolview phase/block pair.
 * @param phase - toolview phase (preparing/start/result); inferred from the block when absent or unknown.
 * @param block - toolview block (StartedToolCall, PreparingToolCall, or ToolResultNode).
 * @param now - current epoch ms when the caller wants a live duration for a running call.
 */
export declare function externalToolView(phase: unknown, block: unknown, now?: number | undefined): ExternalToolView;
//# sourceMappingURL=external-tool-model.d.ts.map