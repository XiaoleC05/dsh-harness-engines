import type { HarnessEngineToolDetail, HarnessEngineToolStatus } from 'dsh-harness';
type JsonRecord = Record<string, unknown>;
/** One Codex tool item mapped to the harness tool event shape. */
export interface CodexToolDescription {
    readonly title: string;
    readonly toolKind: string;
    readonly status: HarnessEngineToolStatus;
    readonly detail: HarnessEngineToolDetail;
}
/** Replace embedded data URLs with a length-only placeholder, keeping surrounding text and ordinary https links. */
export declare function redactDataUrls(value: string): string;
/** Copy JSON-like data with binary payloads redacted and size/depth/cycle bounds applied. */
export declare function sanitizeStructured(value: unknown): unknown;
/** Rebuild the old and new sides of one unified diff. Headers are ignored; hunk bodies carry the content. */
export declare function parseUnifiedDiff(diff: string): {
    readonly oldLines: readonly string[];
    readonly newLines: readonly string[];
} | undefined;
/**
 * Map one Codex app-server item to a harness tool event description.
 * Non-tool items and collaboration calls return undefined so they never become external tool cards.
 */
export declare function describeCodexTool(item: JsonRecord, finished: boolean, previous?: HarnessEngineToolDetail): CodexToolDescription | undefined;
/** One tool event plus its call id, after updating the per-turn accumulation map. */
export interface TrackedCodexTool {
    readonly callId: string;
    readonly description: CodexToolDescription;
}
/**
 * Accumulate in-flight tool facts by call id and clear the entry once the call settles.
 * Non-tool items return undefined and leave the map untouched.
 */
export declare function trackCodexTool(pending: Map<string, HarnessEngineToolDetail>, item: JsonRecord, finished: boolean): TrackedCodexTool | undefined;
export {};
//# sourceMappingURL=tool-details.d.ts.map