import type { Context } from '@deepseek-ai/cordis';
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import { type ProcessSnapshot } from './processes.ts';
type Pressure = {
    contextWindow?: number;
    pressureTokens?: number;
    projectedTokens?: number;
};
/** 压缩只改变占用量，不增加计费量。 */
export declare function contextReadings(meter: ObservableSnapshot<Pressure | undefined>, processes: ObservableSnapshot<ProcessSnapshot>): ObservableSnapshot<Pressure | undefined>;
/** 仅为当前会话提供实时读数，界面和明细仍由 DSH 绘制。 */
export declare function registerContextReadings(ctx: Context): void;
export {};
//# sourceMappingURL=context.d.ts.map