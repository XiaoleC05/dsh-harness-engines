import type { ReactElement, ReactNode, Ref } from 'react';
export type TooltipSide = 'right' | 'left' | 'top' | 'bottom';
type TooltipAlign = 'center' | 'end';
interface TooltipRect {
    left: number;
    right: number;
    top: number;
    bottom: number;
}
export interface PlaceTooltipInput {
    anchor: TooltipRect;
    width: number;
    height: number;
    viewportWidth: number;
    viewportHeight: number;
    side: TooltipSide;
    align: TooltipAlign;
    gap?: number;
}
export interface TooltipPlacement {
    left: number;
    top: number;
    side: TooltipSide;
    width: number;
    height: number;
    overflow: boolean;
}
/** Place a bubble around an anchor rectangle without covering it when a side fits. */
export declare function placeTooltip(input: PlaceTooltipInput): TooltipPlacement;
type AnchorHandler = (event: unknown) => void;
interface AnchorProps {
    ref?: Ref<HTMLElement> | undefined;
    onPointerEnter?: AnchorHandler | undefined;
    onPointerLeave?: AnchorHandler | undefined;
    onPointerDown?: AnchorHandler | undefined;
    onClick?: AnchorHandler | undefined;
    onFocus?: AnchorHandler | undefined;
    onBlur?: AnchorHandler | undefined;
}
export interface TooltipProps {
    label: string | undefined;
    side?: TooltipSide;
    align?: TooltipAlign;
    delayMs?: number;
    focusDelayMs?: number;
    gap?: number;
    disabled?: boolean;
    onlyWhenClipped?: boolean;
    maxWidth?: number;
    children: ReactElement<AnchorProps>;
}
/** Wrap one element and show its label with the same bubble style as the native DSH Tooltip. */
export declare function Tooltip({ label, side, align, delayMs, focusDelayMs, gap, disabled, onlyWhenClipped, maxWidth, children }: TooltipProps): ReactNode;
export {};
//# sourceMappingURL=Tooltip.d.ts.map