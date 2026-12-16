/** Composer-row Agent teamwork switch beside the model seat. */
import { type ReactNode } from 'react';
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { NS } from './locales.ts';
export interface CollaborationToggleInjected {
    /** Save one root Session's Agent teamwork mode. */
    setTeamMode(sessionId: SessionId, enabled: boolean): Promise<string | null>;
}
export type CollaborationToggleProps = PropsRuntime<'conversation.input.left'> & PropsLocale<typeof NS> & InjectFace<CollaborationToggleInjected>;
/** Show and toggle the Session-owned Agent teamwork mode without opening the model menu. */
export declare function CollaborationToggle({ sessionId, useProjection, useSession, useSessions, setTeamMode, t, }: CollaborationToggleProps): ReactNode;
//# sourceMappingURL=CollaborationToggle.d.ts.map