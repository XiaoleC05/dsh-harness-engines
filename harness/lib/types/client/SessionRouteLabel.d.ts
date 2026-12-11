/**
 * Read-only session header chip: the engine, model, and reasoning effort currently in use.
 */
import type { ReactNode } from 'react';
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { ModelCatalogSnapshot } from './route.ts';
import type { NS } from './locales.ts';
/** Catalog used to replace model and effort ids with display names. */
export interface SessionRouteLabelInjected {
    hooks: {
        catalog: ObservableSnapshot<ModelCatalogSnapshot | null>;
    };
}
/** Full component props. */
export type SessionRouteLabelProps = PropsRuntime<'conversation.session.header.actions'> & PropsLocale<typeof NS> & InjectFace<SessionRouteLabelInjected>;
/**
 * Render the current engine, model, and reasoning effort beside the session title.
 * @param props - projections, catalog, and locale.
 * @returns the chip, or null before a selection exists.
 */
export declare function SessionRouteLabel({ sessionId, useProjection, useSession, useSessions, useCatalog, t, }: SessionRouteLabelProps): ReactNode;
//# sourceMappingURL=SessionRouteLabel.d.ts.map