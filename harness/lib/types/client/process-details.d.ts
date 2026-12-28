/** Hover details and expanded drawers for the external-engine process and subagent panel rows. */
import { type ReactNode } from 'react';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { EngineProcessStatus, HarnessSubagent } from '../preferences.ts';
import type { ProcessSource } from './processes.ts';
import type { ProcessTranslate } from './process-locales.ts';
/** Injected into every process/subagent item slot: the shared, reference-counted process observer. */
export interface ProcessDetailsInjected {
    readonly observe: (sessionId: SessionId) => ProcessSource;
}
interface ProcessLocaleProps {
    readonly t: ProcessTranslate;
}
/** Props received by the hover-card body slot components. */
export type ProcessHoverDetailsProps = PropsRuntime<'conversation.session.panel.activity.item.details'> & InjectFace<ProcessDetailsInjected> & ProcessLocaleProps;
/** Props received by the expanded drawer slot components. */
export type ProcessDetailsPanelProps = PropsRuntime<'conversation.session.panel.activity.item.content'> & InjectFace<ProcessDetailsInjected> & ProcessLocaleProps;
/**
 * Compact hover body for the process row: only the current/recent tool calls,
 * which the native hover template does not carry. Mode, context and plan ride
 * in the template's own description lines, so the body repeats none of them.
 */
export declare function ProcessHoverBody({ engine, t, now }: {
    readonly engine: EngineProcessStatus;
    readonly t: ProcessTranslate;
    readonly now?: number;
}): ReactNode;
/**
 * Additive hover body under a native Subagents catalog row: the engine facts
 * the catalog entry does not carry (engine, role, model, background, activity).
 * Rows the engine does not report render nothing and keep the native card.
 */
export declare function SubagentCatalogEnrichment({ sessionId, itemId, observe, t }: ProcessHoverDetailsProps): ReactNode;
/** Expanded drawer body for the process row: header facts, context, plan and up to eight tool calls. */
export declare function ProcessPanelBody({ engine, t, now }: {
    readonly engine: EngineProcessStatus;
    readonly t: ProcessTranslate;
    readonly now?: number;
}): ReactNode;
/** Expanded drawer body for one subagent: identity, state, duration/tokens and only the metadata the engine reported. */
export declare function SubagentPanelBody({ agent, t }: {
    readonly agent: HarnessSubagent;
    readonly t: ProcessTranslate;
}): ReactNode;
/**
 * Hover slot body for the engine process row, keyed by the process activity id.
 * The session panel no longer registers a process row itself; the component is
 * kept for the engine center's process details surface.
 */
export declare function ProcessHoverDetails({ sessionId, itemId, observe, t }: ProcessHoverDetailsProps): ReactNode;
/** Expanded slot entry keyed by `harness-agents`. */
export declare function SubagentDetailsPanel({ sessionId, itemId, observe, t }: ProcessDetailsPanelProps): ReactNode;
/**
 * Expanded slot body for the engine process row, keyed by the process activity
 * id. The session panel no longer registers a process row itself; the component
 * is kept for the engine center's process details surface.
 */
export declare function ProcessDetailsPanel({ sessionId, itemId, observe, t }: ProcessDetailsPanelProps): ReactNode;
export {};
//# sourceMappingURL=process-details.d.ts.map