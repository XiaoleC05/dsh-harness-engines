/**
 * Register the external-engine keyed toolview under the synthetic wire name.
 * The local host SlotMap does not declare the host-owned `tool.call.toolview`
 * slot yet, so only the slot-service face is narrowed here; the slot name,
 * entry key, and locale namespace passed at runtime are the real ones.
 */
import type { Context } from '@deepseek-ai/cordis';
/** Host keyed toolview slot filled by the external tool card. */
export declare const EXTERNAL_TOOL_SLOT = "tool.call.toolview";
/** Keyed entry name: the synthetic tool wire name written by the harness. */
export declare const EXTERNAL_TOOL_KEY = "harness_external";
/**
 * Register the external tool card for `tool.call.toolview` / `harness_external`.
 * @param ctx - client root context providing the slots service.
 */
export declare function registerExternalToolView(ctx: Context): void;
//# sourceMappingURL=register-tool-view.d.ts.map