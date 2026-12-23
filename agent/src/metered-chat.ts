// A chat run with its accounting: the usage of every model call is added up
// in memory, and once the run ends, however it ends, the request's spend
// reservation is settled with the total and the request is recorded for
// `/stats`. So no store write happens between model calls. The chat events
// pass through unchanged.
import type { TokenUsage } from "../../src/shared/chat-contract";
import type { ChatAgent, ChatMessage, ChatRunEvent } from "./chat";
import { addUsage } from "./pricing";
import type { SpendReservation } from "./spend-cap";
import type { ChatOutcome, UsageRecorder } from "./usage";

export type MeteredChatOptions = {
  agent: ChatAgent;
  /** This request's reservation against the spend cap. */
  reservation: SpendReservation;
  usage: UsageRecorder;
  /** When the request arrived (`performance.now()`), for its latency. */
  startedAt: number;
  /** A check question: charged like any other request, but not counted in the usage stats. */
  checkQuestion?: boolean;
  /** Aborts the model call. The run keeps draining: the cut-off call still reports its usage. */
  signal?: AbortSignal;
};

/**
 * Runs the chat and yields its events. Settling and recording are best
 * effort (they never throw), so a failure in one doesn't skip the other.
 */
export async function* meteredChat(
  messages: ChatMessage[],
  { agent, reservation, usage, startedAt, checkQuestion, signal }: MeteredChatOptions,
): AsyncGenerator<ChatRunEvent> {
  const elapsed = () => Math.round(performance.now() - startedAt);
  // What `usage.ts` records once the run ends: no content. A run that never
  // reaches its end (the consumer stopped early) counts as aborted.
  let outcome: ChatOutcome = "aborted";
  let firstTextMs: number | undefined;
  const spent: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  let modelCalls = 0;
  try {
    for await (const event of agent.run(messages, { signal })) {
      if (event.type === "usage") {
        addUsage(spent, event);
        modelCalls = Math.max(modelCalls, event.iteration);
      }
      if (event.type === "text") firstTextMs ??= elapsed();
      if (event.type === "done") outcome = event.stopReason;
      if (event.type === "error") outcome = `error:${event.code}`;
      yield event;
    }
  } finally {
    await reservation.settle(spent);
    await usage.recordChat({
      outcome,
      usage: spent,
      totalMs: elapsed(),
      firstTextMs,
      modelCalls,
      checkQuestion,
    });
  }
}
