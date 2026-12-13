import type { UseProjection } from '@deepseek-ai/dsh-api-session-controller/client';
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { NS } from './locales.ts';
import { type NamedGroup, type RouteSelection } from './route.ts';
type ContextLengthProps = PropsLocale<typeof NS> & {
    useProjection: UseProjection;
    selection: RouteSelection | null;
    groups: readonly NamedGroup[];
    liveWindow?: number | undefined;
    liveUsed?: number | undefined;
};
/** Show the current window independently of cumulative session usage. */
export declare function ContextLength({ useProjection, selection, groups, liveWindow, liveUsed, t }: ContextLengthProps): import("react").JSX.Element | null;
export {};
//# sourceMappingURL=ContextLength.d.ts.map