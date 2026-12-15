import type { Context } from '@deepseek-ai/cordis';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { type EngineChoice, type RouteSelection } from './route.ts';
type CatalogScope = {
    visibleProviders(sessionId: SessionId, selection: RouteSelection | null, groups: readonly {
        id: string;
    }[]): readonly string[] | null;
    watch(sessionId: SessionId, change: () => void): () => void;
};
export declare function registerCatalogScope(ctx: Context, roster: (sessionId: SessionId) => readonly EngineChoice[] | undefined, scope: CatalogScope): void;
export {};
//# sourceMappingURL=catalog-scope.d.ts.map