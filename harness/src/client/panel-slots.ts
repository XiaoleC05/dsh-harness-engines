/**
 * Slots declared by this plugin: the global console body opened by the sidebar launcher.
 * @module
 */
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    /**
     * Body of the global engine console. Root-scoped: no Session id or session
     * projections are injected, so switching conversations cannot change its data.
     */
    'harness.panel': { kind: 'single'; scope: 'root' }
  }
}
