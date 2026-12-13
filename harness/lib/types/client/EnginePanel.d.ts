/** Engine defaults and provider models are profile settings, independent of the conversation lock. */
import { type ReactNode } from 'react';
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { EngineActions } from '../preferences.ts';
import { type ModelCatalogSnapshot, type RouteSelection } from './route.ts';
import type { NS } from './locales.ts';
export declare const PANEL_ID: MainPanelId;
export interface EnginePanelInjected {
    hooks: {
        catalog: ObservableSnapshot<ModelCatalogSnapshot | null>;
    };
    actions: EngineActions;
    selectModel?: (selection: RouteSelection) => Promise<string | null>;
}
export type EnginePanelBodyProps = PropsRuntime<'harness.panel'> & PropsLocale<typeof NS> & InjectFace<EnginePanelInjected>;
export type EnginePanelFrameProps = PropsRuntime<'main'> & PropsRenderSlots<'harness.panel'>;
export declare function EnginePanelFrame({ renderSlot }: EnginePanelFrameProps): ReactNode;
export declare function EnginePanelBody({ sessionId, useProjection, useCatalog, t, actions, selectModel, }: EnginePanelBodyProps): ReactNode;
export declare function EnginePanelIcon({ size }: {
    size: number;
}): ReactNode;
//# sourceMappingURL=EnginePanel.d.ts.map