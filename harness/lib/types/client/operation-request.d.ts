import type { Context } from '@deepseek-ai/cordis';
import type { EngineActions } from '../preferences.ts';
export declare function makeOperationsRequest(ctx: Context, request: NonNullable<EngineActions['request']>): (method: string, data?: unknown, signal?: AbortSignal) => Promise<unknown>;
//# sourceMappingURL=operation-request.d.ts.map