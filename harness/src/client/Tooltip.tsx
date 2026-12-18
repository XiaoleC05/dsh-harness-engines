/** Native-style hover/focus tooltip for harness-owned controls. */
import { cloneElement, Fragment, useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactElement, ReactNode, Ref } from 'react'
import css from './Tooltip.module.css'

export type TooltipSide = 'right' | 'left' | 'top' | 'bottom'
type TooltipAlign = 'center' | 'end'

interface TooltipRect { left: number; right: number; top: number; bottom: number }
export interface PlaceTooltipInput { anchor: TooltipRect; width: number; height: number; viewportWidth: number; viewportHeight: number; side: TooltipSide; align: TooltipAlign; gap?: number }
export interface TooltipPlacement { left: number; top: number; side: TooltipSide; width: number; height: number; overflow: boolean }

/** Place a bubble around an anchor rectangle without covering it when a side fits. */
export function placeTooltip(input: PlaceTooltipInput): TooltipPlacement {
  const { anchor, viewportWidth, viewportHeight, side, align } = input
  const gap = typeof input.gap === 'number' ? input.gap : 8
  const margin = 12
  const maxWidth = Math.max(0, viewportWidth - margin * 2)
  const maxHeight = Math.max(0, viewportHeight - margin * 2)
  const width = Math.min(Math.max(0, input.width), maxWidth)
  const height = Math.min(Math.max(0, input.height), maxHeight)
  const clampX = (x: number): number => Math.max(margin, Math.min(x, viewportWidth - margin - width))
  const clampY = (y: number): number => Math.max(margin, Math.min(y, viewportHeight - margin - height))
  const opposite: Record<TooltipSide, TooltipSide> = { right: 'left', left: 'right', top: 'bottom', bottom: 'top' }
  const horizontal = side === 'right' || side === 'left'
  const candidates: TooltipSide[] = [side, opposite[side], ...(horizontal ? ['bottom', 'top'] as TooltipSide[] : ['right', 'left'] as TooltipSide[])]
  const positions: Record<TooltipSide, { left: number; top: number }> = {
    right: { left: anchor.right + 10, top: clampY((anchor.top + anchor.bottom - height) / 2) },
    left: { left: anchor.left - 10 - width, top: clampY((anchor.top + anchor.bottom - height) / 2) },
    bottom: { left: clampX(align === 'end' ? anchor.right - width : (anchor.left + anchor.right - width) / 2), top: anchor.bottom + gap },
    top: { left: clampX(align === 'end' ? anchor.right - width : (anchor.left + anchor.right - width) / 2), top: anchor.top - gap - height },
  }
  for (const candidate of candidates) {
    const position = positions[candidate]
    if (position.left >= margin && position.top >= margin && position.left + width <= viewportWidth - margin && position.top + height <= viewportHeight - margin) {
      return { ...position, side: candidate, width, height, overflow: false }
    }
  }
  const fallback = positions[side]
  return { left: clampX(fallback.left), top: clampY(fallback.top), side, width, height, overflow: true }
}

type AnchorHandler = (event: unknown) => void
interface AnchorProps {
  ref?: Ref<HTMLElement> | undefined
  onPointerEnter?: AnchorHandler | undefined
  onPointerLeave?: AnchorHandler | undefined
  onPointerDown?: AnchorHandler | undefined
  onClick?: AnchorHandler | undefined
  onFocus?: AnchorHandler | undefined
  onBlur?: AnchorHandler | undefined
}

export interface TooltipProps {
  label: string | undefined
  side?: TooltipSide
  align?: TooltipAlign
  delayMs?: number
  focusDelayMs?: number
  gap?: number
  disabled?: boolean
  onlyWhenClipped?: boolean
  maxWidth?: number
  children: ReactElement<AnchorProps>
}

function pointerType(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined
  const value = (event as { pointerType?: unknown }).pointerType
  return typeof value === 'string' ? value : undefined
}

function clipped(anchor: HTMLElement): boolean {
  if (anchor.scrollWidth > anchor.clientWidth) return true
  for (const el of Array.from(anchor.querySelectorAll<HTMLElement>('*'))) {
    if (el.scrollWidth > el.clientWidth) return true
  }
  return false
}

/** Wrap one element and show its label with the same bubble style as the native DSH Tooltip. */
export function Tooltip({ label, side = 'right', align = 'center', delayMs = 0, focusDelayMs = 0, gap = 8, disabled = false, onlyWhenClipped = false, maxWidth, children }: TooltipProps): ReactNode {
  const [visible, setVisible] = useState(false)
  const anchorRef = useRef<HTMLElement | null>(null)
  const bubbleRef = useRef<HTMLSpanElement | null>(null)
  const triggers = useRef({ hover: false, focus: false })
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pointerFocus = useRef(false)
  const pointerTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const cancel = (): void => {
    if (timer.current !== null) { clearTimeout(timer.current); timer.current = null }
  }
  const withdraw = (): void => {
    cancel()
    triggers.current.hover = false
    triggers.current.focus = false
    setVisible(false)
  }

  useEffect(() => {
    if (disabled) withdraw()
    return () => {
      cancel()
      if (pointerTimer.current !== null) { clearTimeout(pointerTimer.current); pointerTimer.current = null }
    }
  }, [disabled])

  useEffect(() => {
    if (!visible) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') withdraw()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [visible])

  useEffect(() => {
    if (!visible) return undefined
    const bubble = bubbleRef.current
    const anchor = anchorRef.current
    if (bubble === null || anchor === null) return undefined
    const fit = (): void => {
      const rect = anchor.getBoundingClientRect()
      const measured = bubble.getBoundingClientRect()
      const width = measured.width > 0 ? measured.width : bubble.offsetWidth
      const height = measured.height > 0 ? measured.height : bubble.offsetHeight
      const placement = placeTooltip({
        anchor: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
        width, height, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, side, align, gap,
      })
      const horizontal = placement.side === 'right' || placement.side === 'left'
      const offsetX = horizontal ? 0 : align === 'end' ? placement.width : placement.width / 2
      const offsetY = horizontal ? placement.height / 2 : placement.side === 'top' ? placement.height : 0
      bubble.style.left = `${placement.left + offsetX}px`
      bubble.style.top = `${placement.top + offsetY}px`
      bubble.dataset.side = placement.side
      bubble.style.visibility = 'visible'
    }
    fit()
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver === 'function') {
      try { observer = new ResizeObserver(fit); observer.observe(bubble) } catch { observer = null }
    }
    window.addEventListener('resize', fit)
    return () => {
      if (observer !== null) observer.disconnect()
      window.removeEventListener('resize', fit)
    }
  }, [visible, side, align, gap, maxWidth, label])

  const anchorProps = children.props as AnchorProps
  const showNow = (): void => {
    if (disabled || typeof label !== 'string' || label === '') return
    const el = anchorRef.current
    if (el === null) return
    if (onlyWhenClipped && !clipped(el)) return
    setVisible(true)
  }
  const afterDelay = (delay: number): void => {
    cancel()
    if (delay > 0) timer.current = setTimeout(() => { timer.current = null; showNow() }, delay)
    else showNow()
  }
  const chain = (name: keyof AnchorProps, run: (event: unknown) => void): AnchorHandler => (event) => {
    const own = anchorProps[name]
    if (typeof own === 'function') (own as AnchorHandler)(event)
    run(event)
  }
  const mergedRef = (el: HTMLElement | null): void => {
    anchorRef.current = el
    const ref = anchorProps.ref
    if (typeof ref === 'function') ref(el)
    else if (ref != null && typeof ref === 'object') (ref as { current: HTMLElement | null }).current = el
  }
  const propsForAnchor: AnchorProps & { ref: (el: HTMLElement | null) => void } = {
    ref: mergedRef,
    onPointerEnter: chain('onPointerEnter', event => {
      const kind = pointerType(event)
      if (kind === 'touch') return
      if (kind === 'mouse' && typeof window.matchMedia === 'function' && !window.matchMedia('(any-hover: hover)').matches) return
      triggers.current.hover = true
      afterDelay(delayMs)
    }),
    onPointerLeave: chain('onPointerLeave', () => {
      triggers.current.hover = false
      cancel()
      if (!triggers.current.focus) setVisible(false)
    }),
    onPointerDown: chain('onPointerDown', event => {
      pointerFocus.current = true
      if (pointerTimer.current !== null) clearTimeout(pointerTimer.current)
      pointerTimer.current = setTimeout(() => { pointerFocus.current = false; pointerTimer.current = null }, 0)
      if (pointerType(event) === 'touch') withdraw()
    }),
    onClick: chain('onClick', () => {
      triggers.current.focus = false
      cancel()
      setVisible(false)
    }),
    onFocus: chain('onFocus', () => {
      if (pointerFocus.current) return
      triggers.current.focus = true
      afterDelay(focusDelayMs)
    }),
    onBlur: chain('onBlur', () => {
      triggers.current.focus = false
      cancel()
      if (!triggers.current.hover) setVisible(false)
    }),
  }
  const style: CSSProperties = {
    left: 0,
    top: 0,
    visibility: 'hidden',
    ...(maxWidth === undefined ? {} : { maxWidth: `min(${maxWidth}px, calc(100vw - 24px))` }),
  }
  const bubble = visible && typeof label === 'string' && label !== ''
    ? <span ref={bubbleRef} role="tooltip" className={css.bubble} data-side={side} data-align={align} style={style}>
        <span className={css.label}>{label}</span>
      </span>
    : null
  return <Fragment>{cloneElement(children, propsForAnchor)}{bubble}</Fragment>
}
