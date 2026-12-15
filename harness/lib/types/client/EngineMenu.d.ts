/** Engine row and engine list inside the composer model menu. */
import type { ReactNode } from 'react';
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { RouteSelection, ModelCatalogSnapshot } from './route.ts';
import type { NS } from './locales.ts';
/** Catalog and selection callback supplied to the engine list. */
export interface EnginePaneInjected {
    hooks: {
        catalog: ObservableSnapshot<ModelCatalogSnapshot | null>;
    };
    /** Record the chosen model. Null means success; otherwise the string is the failure. */
    selectEngine: (selection: RouteSelection) => Promise<string | null>;
}
/** Full props of the engine summary row. */
export type EngineRowProps = PropsRuntime<'conversation.input.model.options'> & PropsLocale<typeof NS> & InjectFace<Pick<EnginePaneInjected, 'hooks'>>;
/** Full props of the engine list pane. */
export type EnginePaneProps = PropsRuntime<'conversation.input.model.pane'> & PropsLocale<typeof NS> & InjectFace<EnginePaneInjected>;
/**
 * Show the current engine and open its list.
 * @param props - roster, pane navigation, and locale.
 * @returns the row when the host published an engine roster.
 */
export declare function EngineRow({ useProjection, useCatalog, locked, openPane, t }: EngineRowProps): ReactNode;
/**
 * List engines and record the chosen engine's model.
 * @param props - roster, catalog, selection, and locale.
 * @returns the list when the host published an engine roster.
 */
export declare function EnginePane({ useProjection, useCatalog, locked, dismiss, reportFailure, selectEngine, t, }: EnginePaneProps): ReactNode;
//# sourceMappingURL=EngineMenu.d.ts.map