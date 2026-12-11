/**
 * Browser half of the harness plugin: the composer engine row and the session header chip.
 * The host plugin publishes `harnessEngines`; this entry renders it.
 */
import type { Context } from '@deepseek-ai/cordis';
/** Client services required to mount the engine row and header. */
export declare const inject: string[];
/**
 * Register the engine row, its list, and the session header chip.
 * @param ctx - client root context.
 */
export declare function apply(ctx: Context): void;
//# sourceMappingURL=index.d.ts.map