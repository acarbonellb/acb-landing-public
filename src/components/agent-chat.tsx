"use client";

import {
  type FormEvent,
  type RefObject,
  type UIEvent,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { chatRequestLimits } from "@/shared/chat-contract";
import { posthogKey } from "@/lib/analytics";
import type { Turn } from "@/lib/chat-session";
import { analyticsPrivacyNote, chatPrivacyNote } from "@/shared/site-copy";
import { type BridgeAsk, connectChat } from "./chat-bridge";
import { ChatNotice } from "./chat-notice";
import { ChatTranscript } from "./chat-transcript";
import { McpConnect } from "./mcp-connect";
import { TerminalButton } from "./ui";
import { useAgentChat } from "./use-agent-chat";

export function AgentChat({
  chatUrl,
  mcpUrl,
  fetch,
}: {
  chatUrl: string;
  /** Shown to visitors for their own MCP clients. */
  mcpUrl: string;
  fetch?: typeof globalThis.fetch;
}) {
  // A build with site analytics says so in the privacy note.
  const analytics = Boolean(posthogKey());
  const { turns, notice, busy, ask } = useAgentChat({ chatUrl, fetch });
  const [draft, setDraft] = useState("");
  const { logRef, onScroll, resume } = useFollowEnd(turns);
  const inputRef = useRef<HTMLInputElement>(null);
  const holdField = useFieldInView(logRef, inputRef, turns);
  const bridge = useRef<ReturnType<typeof connectChat> | null>(null);
  const inputId = useId();

  /** Sends a question; the transcript goes back to its end to show it. */
  function send(...args: Parameters<typeof ask>) {
    resume();
    holdField();
    void ask(...args);
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const question = draft.trim();
    if (!question || busy) return;
    setDraft("");
    send(question);
  }

  // A question from outside the chat ("ask my agent" in the contact section):
  // bring the chat into view, focus it and send the question as the visitor's
  // message. A failure is answered by the caller's fallback instead of a notice.
  const askFromBridge = useEffectEvent<BridgeAsk>((question, options) => {
    if (busy) return;
    logRef.current?.closest("section")?.scrollIntoView?.({ block: "start" });
    inputRef.current?.focus({ preventScroll: true });
    send(question, { ...options, source: "contact" });
  });

  useEffect(() => {
    const connection = connectChat((question, options) => askFromBridge(question, options));
    bridge.current = connection;
    return () => {
      connection.disconnect();
      bridge.current = null;
    };
  }, []);

  useEffect(() => {
    bridge.current?.setBusy(busy);
  }, [busy]);

  return (
    <div className="space-y-6">
      <ChatTranscript ref={logRef} turns={turns} busy={busy} onScroll={onScroll} />

      {notice && <ChatNotice notice={notice} mcpUrl={mcpUrl} />}

      <form
        onSubmit={onSubmit}
        className="flex items-center gap-2 rounded border border-border px-3 py-2 text-sm focus-within:border-blue"
      >
        <label htmlFor={inputId} className="sr-only">
          Ask the agent a question
        </label>
        <span className="text-green" aria-hidden>
          ❯
        </span>
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={chatRequestLimits.maxMessageChars}
          autoComplete="off"
          placeholder="ask about my experience, projects, stack…"
          // 16px on phones: iOS Safari zooms in on focus into any smaller field.
          // ph-no-capture: kept out of autocapture (docs/analytics.md#events).
          className="ph-no-capture min-w-0 flex-1 bg-transparent text-base text-fg outline-none placeholder:text-comment sm:text-sm"
        />
        <TerminalButton
          type="submit"
          disabled={busy}
          className="shrink-0 px-2 py-0.5 text-fg-dark disabled:opacity-50"
        >
          send ↵
        </TerminalButton>
      </form>

      <p
        role="note"
        aria-label="Privacy"
        className="-mt-4 text-xs leading-relaxed text-comment"
      >
        <span aria-hidden>{"// "}</span>
        {chatPrivacyNote}
        {analytics && ` ${analyticsPrivacyNote}`}
      </p>

      <McpConnect mcpUrl={mcpUrl} />
    </div>
  );
}

/**
 * Keeps the transcript at its end as `turns` grow, until the visitor scrolls
 * up; back at the end, or after `resume`, it follows again.
 */
function useFollowEnd(turns: Turn[]) {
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
function useFieldInView(
  logRef: RefObject<HTMLElement | null>,
  inputRef: RefObject<HTMLElement | null>,
  turns: Turn[],
) {
  /** From the transcript's top to the field, before the turns changed. */
  const distance = useRef(0);

  useLayoutEffect(() => {
    if (!logRef.current || !inputRef.current) return;
    const before = distance.current;
    distance.current = distanceBetween(logRef.current, inputRef.current);
    const pushed = distance.current - before;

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
