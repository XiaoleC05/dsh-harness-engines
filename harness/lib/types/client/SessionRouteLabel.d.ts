/**
 * Session route and processes in the header, context usage in the composer dock.
 */
import type { ReactNode } from 'react';
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { ProcessSnapshot } from './processes.ts';
import type { ModelCatalogSnapshot } from './route.ts';
import type { NS } from './locales.ts';
/** Both surfaces read the same model catalog and live engine snapshot. */
export interface SessionStatusInjected {
    hooks: {
        catalog: ObservableSnapshot<ModelCatalogSnapshot | null>;
        processes: ObservableSnapshot<ProcessSnapshot>;
    };
}
type StatusProps = PropsLocale<typeof NS> & InjectFace<SessionStatusInjected>;
export type SessionRouteLabelProps = PropsRuntime<'conversation.session.header.actions'> & StatusProps;
type ComposerContextProps = PropsRuntime<'conversation.composer.dock'> & StatusProps;
/** Context readings sit beside the composer's session statistics. */
export declare function ComposerContext(props: ComposerContextProps): ReactNode;
/** Render the route and process counts beside the session title. */
export declare function SessionRouteLabel(props: SessionRouteLabelProps): ReactNode;
export {};
//# sourceMappingURL=SessionRouteLabel.d.ts.map