"use client";

import { type FormEvent, type UIEvent, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { chatRequestLimits } from "@/shared/chat-contract";
import { posthogKey } from "@/lib/analytics";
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
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const bridge = useRef<ReturnType<typeof connectChat> | null>(null);
  const inputId = useId();

  // Whether the visitor is at the transcript's end. Kept from the last scroll:
  // once new text has landed, its old end no longer is the end.
  const atEnd = useRef(true);

  useEffect(() => {
    const el = logRef.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [turns]);

  function onTranscriptScroll(e: UIEvent<HTMLDivElement>) {
    const { scrollHeight, clientHeight, scrollTop } = e.currentTarget;
    // Within a pixel: scrollTop can be fractional, the heights are rounded.
    atEnd.current = scrollHeight - clientHeight - scrollTop <= 1;
  }

  /** Sends a question; the transcript goes back to its end to show it. */
  function send(...args: Parameters<typeof ask>) {
    atEnd.current = true;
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
      <ChatTranscript ref={logRef} turns={turns} busy={busy} onScroll={onTranscriptScroll} />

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
