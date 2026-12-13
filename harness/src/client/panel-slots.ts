/**
 * Slots declared by this plugin: the resident engine panel that the sidebar
 * launcher opens, and the body it renders inside the main column.
 * @module
 */
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    /**
     * Body of the resident engine panel. Bound to the Session the main column
     * currently shows, so the roster, the recorded selection, and the lock are
     * that Session's.
     */
    'harness.panel': { kind: 'single'; scope: 'session-maybe' }
  }
}
