/** Collaboration-mode row inside the model-selection menu. */
import { type ReactNode } from 'react';
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { NS } from './locales.ts';
export interface CollaborationToggleInjected {
    /** Save one root Session's Agent teamwork mode. */
    setTeamMode(enabled: boolean): Promise<string | null>;
}
export type CollaborationToggleProps = PropsRuntime<'conversation.input.model.options'> & PropsLocale<typeof NS> & InjectFace<CollaborationToggleInjected>;
/** One visible '协作模式' button in the model/engine list. It toggles directly; locked Sessions stay read-only. */
export declare function CollaborationToggle({ sessionId, useProjection, useSession, useSessions, locked, reportFailure, setTeamMode, t, }: CollaborationToggleProps): ReactNode;
//# sourceMappingURL=CollaborationToggle.d.ts.map