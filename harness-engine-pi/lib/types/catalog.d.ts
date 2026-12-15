import type { HarnessEngineModel } from 'dsh-harness';
import type { RouteConfig } from './index.ts';
export interface PiCatalog {
    readonly routes: Record<string, {
        readonly provider: string;
        readonly models: readonly HarnessEngineModel[];
    }>;
    readonly selection: {
        readonly provider: string;
        readonly model: string;
    };
}
/** Resolve Pi provider names separately from the DSH route ids. Only registered DSH ids can change live. */
export declare function readPiCatalog(dir: string, configured: Record<string, RouteConfig>, registered?: Readonly<Record<string, string>>): PiCatalog;
//# sourceMappingURL=catalog.d.ts.map