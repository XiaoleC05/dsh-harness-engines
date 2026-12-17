/** Plugins-page tab: information and explicit diagnostics for the eleven engine catalog entries. */
import { type ReactNode } from 'react';
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { CheckRow, EngineActions } from '../preferences.ts';
import type { NS } from './locales.ts';
import type { ModelCatalogSnapshot } from './route.ts';
export interface EngineCenterInjected {
    /** Existing Harness actions request; only explicit `check` and `probe-receipt` actions use it. */
    readonly request?: NonNullable<EngineActions['request']> | undefined;
    /** Public Host panel navigation: open the existing Harness engine/model console. */
    readonly openConfig?: (() => void) | undefined;
    /** Public model catalog snapshot used to offer target engines/models without probing. */
    readonly catalog?: ObservableSnapshot<ModelCatalogSnapshot | null> | undefined;
}
export type EngineCenterProps = PropsRuntime<'plugins.tab'> & PropsLocale<typeof NS> & InjectFace<EngineCenterInjected>;
export type EngineCenterDetectionStatus = 'unchecked' | 'checking' | 'checked' | 'error' | 'cancelled' | 'missing';
export interface EngineCenterDetection {
    readonly status: EngineCenterDetectionStatus;
    readonly row?: CheckRow;
    readonly checkedAt?: number;
    readonly error?: string;
}
/** Render the engine list or one engine detail page from the public plugins.tab owner props. */
export declare function EngineCenter({ page, openPage, closePage, request, openConfig, catalog, useSessions, t }: EngineCenterProps): ReactNode;
export default EngineCenter;
//# sourceMappingURL=EngineCenter.d.ts.map