/** Ambient composer-dock Agent teamwork control. */
import { type ReactNode } from 'react';
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { NS } from './locales.ts';
export interface CollaborationToggleInjected {
    /** Save one root Session's Agent teamwork mode. */
    setTeamMode(sessionId: SessionId, enabled: boolean): Promise<string | null>;
}
export type CollaborationToggleProps = PropsRuntime<'conversation.composer.dock'> & PropsLocale<typeof NS> & InjectFace<CollaborationToggleInjected>;
/** Toggle the Session's Agent teamwork below the composer without crowding its tool row. */
export declare function CollaborationToggle({ sessionId, useProjection, useSession, useSessions, setTeamMode, t, }: CollaborationToggleProps): ReactNode;
//# sourceMappingURL=CollaborationToggle.d.ts.map