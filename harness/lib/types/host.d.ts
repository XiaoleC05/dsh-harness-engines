/**
 * Host APIs whose package and export moved after DeepSeek Harness 0.2.2.
 * Plugin records append through the Session class that created the instance: a newer workspace
 * exports them from `@deepseek-ai/dsh-session-store`, and 0.2.2 exports them from `@deepseek-ai/dsh-session`.
 * Credential values are read from `ctx.credentials` when that service is mounted.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis';
/** One plugin record read back from a committed event. */
export interface HostPluginRecord {
    readonly type: string;
    readonly seq: number;
    readonly data: unknown;
}
/**
 * Load plugin-record writers and align `LlmError` with the Host that owns `ctx.llm`.
 * @param ctx - harness service context.
 */
export declare function prepareHostRuntime(ctx: Context): Promise<void>;
/**
 * Append one plugin record with the writer that owns `session`.
 * @param session - Session whose log receives the record.
 * @param type - `plugin:` record name.
 * @param data - JSON payload.
 * @returns the committed sequence number.
 */
export declare function appendHostRecord(session: object, type: string, data: unknown): number;
/**
 * Read one event as a plugin record.
 * @param event - a committed Session event.
 * @returns the record, or undefined when the event is not a plugin record.
 */
export declare function readHostRecord(event: object): HostPluginRecord | undefined;
/**
 * Resolve one credential reference through the mounted credentials service, then the process environment.
 * @param ctx - context that may provide `credentials`.
 * @param reference - credential reference name, such as an environment variable.
 * @returns the value, or undefined when it is unset or blank.
 */
export declare function resolveCredentialValue(ctx: Context, reference: string): Promise<string | undefined>;
//# sourceMappingURL=host.d.ts.map