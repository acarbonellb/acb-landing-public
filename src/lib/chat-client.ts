// Browser client for the agent's `POST /chat` SSE endpoint (docs/chat-contract.md;
// the shapes in `src/shared/chat-contract.ts`). It turns the
// wire protocol into the few events the UI renders, and folds every failure (HTTP error, stream `error`
// event, network failure, truncated stream) into one typed `error` event.
import type {
  ChatErrorCode,
  ChatEvent,
  ChatRequest,
  ChatRequestMessage,
  ChatStopReason,
  HttpErrorBody,
  HttpErrorCode,
} from "@/shared/chat-contract";

export type { ChatRequestMessage };

/**
 * What the UI shows for a failure: wire error codes folded into four kinds.
 * `closed_today` is the daily budget's refusal (`daily_budget_reached`).
 */
export type ChatErrorKind = "rate_limited" | "closed_today" | "unavailable" | "error";

export type ChatClientEvent =
  | Extract<ChatEvent, { type: "text" | "tool_call" }>
  /** The address a `get_contact` result returned: the only kind the answer may link. */
  | { type: "contact"; email: string }
  /** `signature` is absent only if the agent sent none (one that predates signed answers). */
  | { type: "done"; stopReason: ChatStopReason; signature?: string }
  | {
      type: "error";
      kind: ChatErrorKind;
      message?: string;
      retryAfterSeconds?: number;
      /**
       * ISO time the limit that refused the chat resets: the spend cap (next
       * UTC month, `unavailable`), the daily budget (next UTC day,
       * `closed_today`) or the daily quota (next UTC day, `rate_limited`).
       */
      resetsAt?: string;
    };

// What arrives off the wire: shaped like the contract, but unchecked.
type ErrorPayload = Partial<Record<keyof HttpErrorBody["error"], unknown>>;

function kindOf(code: unknown, status?: number): ChatErrorKind {
  const known = code as HttpErrorCode | ChatErrorCode | undefined;
  if (known === "rate_limited" || status === 429) return "rate_limited";
  if (known === "daily_budget_reached") return "closed_today";
  if (known === "unavailable" || status === 503) return "unavailable";
  return "error";
}

function seconds(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n >= 0
    ? Math.ceil(n)
    : undefined;
}

function isoDate(value: unknown): string | undefined {
  return typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? value
    : undefined;
}

function toError(
  payload: ErrorPayload | undefined,
  status?: number,
  retryAfterHeader?: string | null,
): ChatClientEvent {
  const event: ChatClientEvent = {
    type: "error",
    kind: kindOf(payload?.code, status),
  };
  if (typeof payload?.message === "string" && payload.message) {
    event.message = payload.message;
  }
  const retry =
    seconds(retryAfterHeader ?? undefined) ??
    seconds(payload?.retryAfterSeconds);
  if (retry !== undefined) event.retryAfterSeconds = retry;
  const resetsAt = isoDate(payload?.resetsAt);
  if (resetsAt !== undefined) event.resetsAt = resetsAt;
  return event;
}

async function errorFromResponse(res: Response): Promise<ChatClientEvent> {
  let payload: ErrorPayload | undefined;
  try {
    const body = (await res.json()) as { error?: ErrorPayload };
    payload = body?.error;
  } catch {
    // Not JSON (e.g. a proxy's HTML error page): fall back on the status.
  }
  return toError(payload, res.status, res.headers.get("Retry-After"));
}

// Parses one SSE frame's `data:` lines into the JSON event it carries.
function parseFrame(frame: string): Record<string, unknown> | undefined {
  const data = frame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
  if (!data) return undefined;
  try {
    return JSON.parse(data) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function toClientEvent(e: Record<string, unknown>): ChatClientEvent | undefined {
  switch (e.type) {
    case "text":
      return typeof e.delta === "string"
        ? { type: "text", delta: e.delta }
        : undefined;
    case "tool_call":
      return {
        type: "tool_call",
        id: String(e.id),
        name: String(e.name),
        input: e.input,
      };
    case "done": {
      // Unchecked off the wire: an unknown reason just gets no note in the UI.
      const done: ChatClientEvent = {
        type: "done",
        stopReason: String(e.stopReason) as ChatStopReason,
      };
      if (typeof e.signature === "string" && e.signature) done.signature = e.signature;
      return done;
    }
    case "tool_result": {
      if (e.name !== "get_contact" || e.isError !== false) return undefined;
      const email = (e.output as { email?: unknown } | null)?.email;
      return typeof email === "string" ? { type: "contact", email } : undefined;
    }
    case "error":
      return toError(e as ErrorPayload);
    default:
      // Other tool results, usage and future events are not rendered.
      return undefined;
  }
}

export async function* streamChat(
  url: string,
  messages: ChatRequestMessage[],
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): AsyncGenerator<ChatClientEvent> {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);

  const request: ChatRequest = { messages };
  let res: Response;
  try {
    res = await doFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: options.signal,
    });
  } catch {
    if (options.signal?.aborted) return;
    yield {
      type: "error",
      kind: "error",
      message: "Couldn't reach the agent. Check your connection and try again.",
    };
    return;
  }

  if (!res.ok || !res.body) {
    yield await errorFromResponse(res);
    return;
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value.replace(/\r\n?/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const raw = parseFrame(frame);
        const event = raw && toClientEvent(raw);
        if (!event) continue;
        yield event;
        if (event.type === "done" || event.type === "error") return;
      }
    }
  } catch {
    if (options.signal?.aborted) return;
  } finally {
    reader.cancel().catch(() => {});
  }
  yield {
    type: "error",
    kind: "error",
    message: "The answer was cut off. Please try again.",
  };
}
