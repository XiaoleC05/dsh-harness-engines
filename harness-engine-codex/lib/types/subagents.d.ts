/** Child-thread metadata from the Codex app-server. Never retain tool prompts or agent replies. */
import type { HarnessSubagent } from 'dsh-harness';
/** Multiple tool calls and thread events can report the same child. Key by its thread, never by a tool id. */
export declare class CodexSubagents {
    private readonly now;
    private readonly agents;
    constructor(now?: () => number);
    snapshot(): readonly HarnessSubagent[];
    private update;
    /** The parent tool's status describes the request. Child outcomes are in agentsStates. */
    item(parent: string, value: unknown, late?: boolean): void;
    /** Child notifications have their own turn ids and can arrive while the parent is idle. */
    thread(parent: string, method: string, params: Record<string, unknown>): void;
}
//# sourceMappingURL=subagents.d.ts.map