/** 会话标题仅保留路由，活动由原生面板管理。 */
import { type ReactNode } from 'react';
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { HostRouteState, ModelCatalogSnapshot } from './route.ts';
import type { NS } from './locales.ts';
export interface SessionStatusInjected {
    hooks: {
        catalog: ObservableSnapshot<ModelCatalogSnapshot | null>;
        /** The Host model directory's effective current selection, shared with the native model trigger. */
        hostRoute: ObservableSnapshot<HostRouteState>;
    };
}
type StatusProps = PropsLocale<typeof NS> & InjectFace<SessionStatusInjected>;
export type SessionRouteLabelProps = PropsRuntime<'conversation.session.header.actions'> & StatusProps;
export declare function SessionRouteLabel(props: SessionRouteLabelProps): ReactNode;
export {};
//# sourceMappingURL=SessionRouteLabel.d.ts.map