/** Translator seat compatible with the host locale `t` (unknown keys fall back to the key). */
export type ExternalToolTranslate = (key: string, params?: Record<string, unknown>) => string;
/**
 * Slot props the host supplies to keyed toolviews. Everything beyond the fields
 * this card reads is accepted and ignored so older/newer host props never break
 * rendering; `t` is optional here so direct rendering in tests still works.
 */
export interface ExternalToolCardProps {
    phase?: unknown;
    block?: unknown;
    t?: ExternalToolTranslate | undefined;
    toolName?: unknown;
    callId?: unknown;
    cwd?: unknown;
    home?: unknown;
    useDisclosure?: unknown;
    openFile?: unknown;
    loadImage?: unknown;
    inspect?: unknown;
    sessionId?: unknown;
    [key: string]: unknown;
}
/**
 * Render one external tool call in native-style compact/expanded form.
 * @param props - keyed toolview props supplied by the host slot renderer.
 * @returns the tool card.
 */
export declare function ExternalToolCard(props: ExternalToolCardProps): import("react").JSX.Element;
//# sourceMappingURL=ExternalToolCard.d.ts.map