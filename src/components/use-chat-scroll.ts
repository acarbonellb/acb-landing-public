import { type RefObject, type UIEvent, useLayoutEffect, useRef } from "react";
import type { Turn } from "@/lib/chat-session";

/**
 * Keeps the transcript at its end as `turns` grow, until the visitor scrolls
 * up; back at the end, or after `resume`, it follows again.
 */
export function useFollowEnd(turns: Turn[]) {
  const logRef = useRef<HTMLDivElement>(null);
  const position = useRef<Position>({ following: true, top: 0 });

  // In the commit that adds the text, so it is never painted out of place.
  useLayoutEffect(() => {
    const el = logRef.current;
    if (!el) return;
    // The visitor may have scrolled since the last scroll event.
    const { following } = positionOf(el, position.current);
    if (following) el.scrollTop = el.scrollHeight;
    position.current = { following, top: el.scrollTop };
  }, [turns]);

  return {
    logRef,
    onScroll: (e: UIEvent<HTMLDivElement>) => {
      position.current = positionOf(e.currentTarget, position.current);
    },
    resume: () => {
      position.current = { following: true, top: 0 };
    },
  };
}

/** Where the transcript is scrolled to, and whether it follows its end. */
type Position = { following: boolean; top: number };

/**
 * Being away from the end is not enough to stop following: new text, or a
 * turned phone, moves the end away too. Only a visitor moves the position up.
 */
function positionOf(el: HTMLElement, last: Position): Position {
  const top = el.scrollTop;
  // Within a pixel: scrollTop can be fractional, the heights are rounded.
  const atEnd = el.scrollHeight - el.clientHeight - top <= 1;
  return { following: atEnd || (last.following && top >= last.top), top };
}

/** How close to the bottom edge the text field may be pushed: clear of the cookie notice. */
const fieldMargin = 40;

/**
 * Keeps the text field in view as `turns` grow above it: the page scrolls by
 * what they pushed the field past the bottom edge, and never by more, so a
 * field the visitor scrolled away stays away. Call the returned function
 * before a question is sent, to measure from where the field is then.
 */
export function useFieldInView(
  logRef: RefObject<HTMLElement | null>,
  inputRef: RefObject<HTMLElement | null>,
  turns: Turn[],
) {
  /** From the transcript's top to the field, before the turns changed; null before the first measure. */
  const distance = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (!logRef.current || !inputRef.current) return;
    const before = distance.current;
    const now = distanceBetween(logRef.current, inputRef.current);
    distance.current = now;
    // On mount nothing has grown yet: there is only a distance to keep.
    if (before === null) return;
    const pushed = now - before;

    const field = inputRef.current.getBoundingClientRect();
    const visible = visibleArea();
    // Within a pixel: a browser that reveals the field leaves it on the edge.
    const wasInView =
      field.top - pushed >= visible.top - 1 && field.bottom - pushed <= visible.bottom + 1;
    // Rounded up: Safari scrolls by whole pixels, and over many small pieces
    // the lost fractions would add up and drop the field.
    const past = Math.ceil(Math.min(pushed, field.bottom + fieldMargin - visible.bottom));
    // Instant: the page's smooth scrolling would lag behind the answer.
    if (wasInView && past > 0) window.scrollBy({ top: past, behavior: "instant" });
  }, [logRef, inputRef, turns]);

  return () => {
    if (!logRef.current || !inputRef.current) return;
    distance.current = distanceBetween(logRef.current, inputRef.current);
  };
}

const distanceBetween = (above: HTMLElement, below: HTMLElement) =>
  below.getBoundingClientRect().top - above.getBoundingClientRect().top;

/**
 * The part of the window the visitor sees, in the coordinates of
 * `getBoundingClientRect`. By default a phone's keyboard covers the window
 * without resizing it, and only the visual viewport shrinks.
 */
function visibleArea() {
  const visual = window.visualViewport;
  const top = visual?.offsetTop ?? 0;
  return { top, bottom: top + (visual?.height ?? window.innerHeight) };
}
