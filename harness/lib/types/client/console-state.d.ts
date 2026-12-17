/** Pure view-model helpers for the global engine console. */
import type { CheckRow, EngineView, TurnMetrics } from '../preferences.ts';
import { type ModelCatalogSnapshot } from './route.ts';
export type HealthLevel = 'ok' | 'warn' | 'critical' | 'unknown';
export type FieldTone = 'ok' | 'warn' | 'error' | 'unknown';
export type CheckFieldKey = 'installed' | 'auth' | 'network' | 'models';
export interface CheckField {
    readonly key: CheckFieldKey;
    readonly value: string;
    readonly tone: FieldTone;
}
export interface EngineAssessment {
    readonly name: string;
    readonly tone: HealthLevel;
    readonly fields: readonly CheckField[];
}
export interface HealthSummary {
    readonly total: number;
    readonly healthy: number;
    readonly warning: number;
    readonly critical: number;
    readonly unknown: number;
    readonly state: 'pending' | 'ok' | 'warning' | 'critical' | 'unknown';
}
/** 一行检测的四个维度各自保留语义，整体取最严重的已知状态。 */
export declare function assessCheck(row: CheckRow): EngineAssessment;
export declare function summarizeHealth(rows: readonly CheckRow[] | undefined): HealthSummary;
/** 与引擎编辑器相同：内置目录加用户覆盖，仅统计实际可选模型。 */
export declare function countAvailableModels(engines: readonly EngineView[] | undefined, catalog: ModelCatalogSnapshot | null): number | undefined;
export type CallOutcome = 'completed' | 'issue' | 'cancelled' | 'other';
export declare function callOutcome(status: string): CallOutcome;
export interface CallSummary {
    readonly total: number;
    readonly completed: number;
    readonly issues: number;
    readonly cancelled: number;
    readonly other: number;
    readonly successRate?: number;
    readonly costUsd: number;
    readonly hasCost: boolean;
    readonly input: number;
    readonly output: number;
    readonly hasTokens: boolean;
}
export declare function summarizeMetrics(metrics: readonly TurnMetrics[]): CallSummary;
export declare function formatDuration(ms: number | undefined): string;
export declare function formatCount(value: number | undefined): string;
export declare function formatCost(cost: number | undefined): string;
export declare function formatClock(timestamp: number | undefined): string;
export declare function shortId(id: string): string;
//# sourceMappingURL=console-state.d.ts.map