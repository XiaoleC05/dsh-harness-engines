import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { InjectFace, PropsLocale, PropsRuntime, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client';
import { type ProcessSnapshot } from './processes.ts';
import type { NS } from './locales.ts';
type LiveStatus = ReadonlyMap<SessionId, {
    running: boolean | undefined;
    pendingInteraction?: unknown;
    completionFailed?: boolean;
}>;
export type SubagentBarProps = PropsRuntime<'conversation.session.header.utilities'> & PropsLocale<typeof NS> & InjectFace<{
    hooks: {
        processes: ObservableSnapshot<ProcessSnapshot>;
    };
}> & {
    useSessionStatus?: SnapshotSelectorHook<LiveStatus>;
};
/** Show the current session's known agents even if its engine has no active commands. */
export declare function SubagentBar(props: SubagentBarProps): import("react").JSX.Element;
export {};
//# sourceMappingURL=SubagentBar.d.ts.map