/** Pure helpers for the engine center explicit model probe form. */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client';
import { type EngineCenterId } from './engine-center-data.ts';
import { type ModelCatalogSnapshot } from './route.ts';
/** Structured receipt returned by the host `probe-receipt` operation. */
export interface EngineProbeReceipt {
    readonly accepted: boolean;
    readonly completed: boolean;
    readonly upstreamConfirmed: boolean;
    readonly message: string;
}
/** Parse a receipt without trusting an arbitrary RPC result. */
export declare function asEngineProbeReceipt(value: unknown): EngineProbeReceipt | undefined;
export interface ProbeSessionOption {
    readonly id: string;
    readonly label: string;
}
/** List host catalog sessions in host order; no session is selected implicitly. */
export declare function probeSessionOptions(list: SessionListState | undefined): readonly ProbeSessionOption[];
export interface ProbeModelOption {
    readonly key: string;
    readonly provider: string;
    readonly model: string;
    readonly label: string;
}
export interface ProbeEngineOption {
    readonly id: EngineCenterId;
    readonly name: string;
    readonly models: readonly ProbeModelOption[];
    readonly defaultKey?: string;
}
/** Build target choices from the public model catalog snapshot; the current engine is selected by the page. */
export declare function probeEngineOptions(catalog: ModelCatalogSnapshot | null | undefined): readonly ProbeEngineOption[];
//# sourceMappingURL=engine-center-probe.d.ts.map