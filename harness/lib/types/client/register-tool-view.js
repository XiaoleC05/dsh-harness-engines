import { ExternalToolCard } from "./ExternalToolCard.js";
import { NS } from "./locales.js";
/** Host keyed toolview slot filled by the external tool card. */
export const EXTERNAL_TOOL_SLOT = 'tool.call.toolview';
/** Keyed entry name: the synthetic tool wire name written by the harness. */
export const EXTERNAL_TOOL_KEY = 'harness_external';
/**
 * Register the external tool card for `tool.call.toolview` / `harness_external`.
 * @param ctx - client root context providing the slots service.
 */
export function registerExternalToolView(ctx) {
    const slots = ctx.slots;
    slots.inject(EXTERNAL_TOOL_SLOT, () => slots.register({
        name: EXTERNAL_TOOL_SLOT,
        key: EXTERNAL_TOOL_KEY,
        locale: NS,
    }, ExternalToolCard));
}
//# sourceMappingURL=register-tool-view.js.map