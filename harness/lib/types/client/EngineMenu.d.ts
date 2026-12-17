/** Engine row and engine list inside the composer model menu. */
import type { ReactNode } from 'react';
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { RouteSelection, ModelCatalogSnapshot } from './route.ts';
import type { NS } from './locales.ts';
/** Catalog, selection, and lock callbacks supplied to the engine list. */
export interface EnginePaneInjected {
    hooks: {
        catalog: ObservableSnapshot<ModelCatalogSnapshot | null>;
    };
    /** Record the chosen model. Null means success; otherwise the string is the failure. */
    selectEngine: (selection: RouteSelection) => Promise<string | null>;
    /** Explicitly lock the displayed selection. Null means success; otherwise the string is the failure. */
    lockSelection: (selection: RouteSelection) => Promise<string | null>;
}
/** Full props of the engine summary row. */
export type EngineRowProps = PropsRuntime<'conversation.input.model.options'> & PropsLocale<typeof NS> & InjectFace<Pick<EnginePaneInjected, 'hooks'>>;
/** Full props of the engine list pane. */
export type EnginePaneProps = PropsRuntime<'conversation.input.model.pane'> & PropsLocale<typeof NS> & InjectFace<EnginePaneInjected>;
/**
 * Show the current engine and its selection state, then open its list.
 * A Session-locked row stays reachable so its read-only engine list remains available.
 * @param props - roster, pane navigation, and locale.
 * @returns the row when the host published an engine roster.
 */
export declare function EngineRow({ useProjection, useCatalog, locked: hostLocked, openPane, t }: EngineRowProps): ReactNode;
/**
 * List engines, record the chosen engine's model, and explicitly lock the displayed route.
 * Once the Session is locked, the same pane lists every engine as read-only.
 * @param props - roster, catalog, selection, lock action, and locale.
 * @returns the pane when the host published an engine roster or a locked selection.
 */
export declare function EnginePane({ useProjection, useCatalog, locked: hostLocked, dismiss, reportFailure, selectEngine, lockSelection, t, }: EnginePaneProps): ReactNode;
//# sourceMappingURL=EngineMenu.d.ts.map