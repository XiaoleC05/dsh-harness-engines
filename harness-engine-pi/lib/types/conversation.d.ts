import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';
import type { HarnessEngineCapabilities, HarnessEngineConversation, HarnessEngineOpenRequest } from 'dsh-harness';
export interface PiConversationSpec {
    readonly displayName: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly provider?: string;
    readonly tools?: readonly string[];
    /** DSH-managed Pi agent directory; its `mcp.json` overrides same-named native entries. */
    readonly agentDir?: string;
    /** Original Pi agent directory before DSH overrides `PI_CODING_AGENT_DIR`. */
    readonly nativeAgentDir?: string;
    readonly startTimeoutMs: number;
    readonly cancelGraceMs: number;
    readonly disposeEofGraceMs: number;
    readonly disposeGraceMs: number;
    readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle;
    readonly warn: (message: string, error: unknown) => void;
}
/** Capability selection supplied by a harness core that supports engine isolation. */
export type PiCapabilities = HarnessEngineCapabilities;
/** One native Pi MCP server converted for `pi.registerMcpServer`. */
export interface PiMcpRegistration {
    readonly name: string;
    readonly config: Readonly<Record<string, unknown>>;
}
/**
 * Explicit skill paths for capability-aware sessions. Virtual or pathless entries cannot be passed
 * to Pi's CLI and are skipped; enabled file-backed skills keep their original order.
 * @param capabilities - skills selected by the Host.
 * @returns non-empty paths to pass as repeated `--skill` arguments.
 */
export declare function piSkillPaths(capabilities: PiCapabilities): string[];
/**
 * Select native Pi MCP servers. The original agent directory supplies the base entries, the
 * DSH-managed directory overrides same-named entries, and an omitted capability flag keeps a
 * server. Only transports and fields accepted by `pi.registerMcpServer` are emitted.
 * @param capabilities - selected native server names.
 * @param nativeAgentDir - original Pi agent directory.
 * @param agentDir - DSH-managed Pi agent directory whose entries win name collisions.
 * @returns registration objects in source order.
 */
export declare function selectPiNativeMcpServers(capabilities: PiCapabilities, nativeAgentDir: string, agentDir: string): Promise<PiMcpRegistration[]>;
/** Keep the potentially large instruction text off the process command line. */
export declare function openPiConversation(spec: PiConversationSpec, request: HarnessEngineOpenRequest): Promise<HarnessEngineConversation>;
//# sourceMappingURL=conversation.d.ts.map