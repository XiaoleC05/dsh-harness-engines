/**
 * Register the external-engine keyed toolview under the synthetic wire name.
 * The local host SlotMap does not declare the host-owned `tool.call.toolview`
 * slot yet, so only the slot-service face is narrowed here; the slot name,
 * entry key, and locale namespace passed at runtime are the real ones.
 */
import type { Context } from '@deepseek-ai/cordis'
import { ExternalToolCard } from './ExternalToolCard.tsx'
import { NS } from './locales.ts'

/** Host keyed toolview slot filled by the external tool card. */
export const EXTERNAL_TOOL_SLOT = 'tool.call.toolview'
/** Keyed entry name: the synthetic tool wire name written by the harness. */
export const EXTERNAL_TOOL_KEY = 'harness_external'

interface ExternalToolSlotService {
  inject(name: string, register: () => unknown): unknown
  register(options: { name: string; key: string; locale: string }, component: unknown): unknown
}

/**
 * Register the external tool card for `tool.call.toolview` / `harness_external`.
 * @param ctx - client root context providing the slots service.
 */
export function registerExternalToolView(ctx: Context): void {
  const slots = ctx.slots as unknown as ExternalToolSlotService
  slots.inject(EXTERNAL_TOOL_SLOT, () => slots.register({
    name: EXTERNAL_TOOL_SLOT,
    key: EXTERNAL_TOOL_KEY,
    locale: NS,
  }, ExternalToolCard))
}
