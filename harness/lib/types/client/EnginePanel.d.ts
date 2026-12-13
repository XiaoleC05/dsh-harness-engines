/**
 * Resident engine panel: the sidebar launcher's page. Read-only — it lists every
 * engine the host published and marks the one the main Session is bound to.
 * Switching stays in the composer's model menu, which owns that decision.
 */
import type { ReactNode } from 'react';
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { ModelCatalogSnapshot } from './route.ts';
import type { NS } from './locales.ts';
/** Panel id shared by the `main` occupant and the sidebar launcher. */
export declare const PANEL_ID: MainPanelId;
/** Catalog the panel reads to name models and efforts. */
export interface EnginePanelInjected {
    hooks: {
        catalog: ObservableSnapshot<ModelCatalogSnapshot | null>;
    };
}
/** Full props of the panel body. */
export type EnginePanelBodyProps = PropsRuntime<'harness.panel'> & PropsLocale<typeof NS> & InjectFace<EnginePanelInjected>;
/** Full props of the panel frame that owns the body slot. */
export type EnginePanelFrameProps = PropsRuntime<'main'> & PropsRenderSlots<'harness.panel'>;
/**
 * Render the panel body slot inside the main column.
 * @param props - the declared body slot.
 * @returns the body, or nothing while no registration exists.
 */
export declare function EnginePanelFrame({ renderSlot }: EnginePanelFrameProps): ReactNode;
/**
 * Show the engine roster of the main Session and which one it is bound to.
 * @param props - projections, catalog, and locale.
 * @returns the roster, or the reason there is nothing to show.
 */
export declare function EnginePanelBody({ sessionId, useProjection, useCatalog, t }: EnginePanelBodyProps): ReactNode;
/**
 * Sidebar launcher icon of the engine panel.
 * @param props - requested square edge.
 * @returns the hub glyph.
 */
export declare function EnginePanelIcon({ size }: {
    size: number;
}): ReactNode;
//# sourceMappingURL=EnginePanel.d.ts.map