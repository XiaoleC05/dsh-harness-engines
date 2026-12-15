import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';
import type { HarnessEngineConversation, HarnessEngineOpenRequest } from 'dsh-harness';
export interface PiConversationSpec {
    readonly displayName: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly provider?: string;
    readonly tools?: readonly string[];
    readonly startTimeoutMs: number;
    readonly cancelGraceMs: number;
    readonly disposeEofGraceMs: number;
    readonly disposeGraceMs: number;
    readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle;
    readonly warn: (message: string, error: unknown) => void;
}
/** Keep the potentially large instruction text off the process command line. */
export declare function openPiConversation(spec: PiConversationSpec, request: HarnessEngineOpenRequest): Promise<HarnessEngineConversation>;
//# sourceMappingURL=conversation.d.ts.map