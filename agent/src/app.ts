import { randomUUID } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { createMiddleware } from "hono/factory";
import { streamSSE } from "hono/streaming";
import * as z from "zod";
import {
  checkQuestionHeader,
  type HttpErrorBody,
  type HttpErrorCode,
} from "../../src/shared/chat-contract";
import type { AnswerSigner, VerifiedConversation } from "./answer-signing";
import { chatRequestSchema, createChatAgent, errorMessages, type ChatLimits } from "./chat";
import { describeError, logEvent, logStoreError, withRequestId } from "./log";
import type { DailyQuota } from "./daily-quota";
import type { DeepHealthCheck } from "./health";
import { createMcpServer } from "./mcp";
import { meteredChat } from "./metered-chat";
import type { ModelClient } from "./model";
import { watchingProviderLimit, type ProviderLimitWatch } from "./provider-limit";
import { globalKey, type RateLimiter } from "./rate-limit";
import type { SpendCap, SpendCapStatus } from "./spend-cap";
import { combineReservations } from "./spend-holds";
import type { Toolset } from "./tools";
import { logChatRequest, type ChatOutcome, type UsageRecorder } from "./usage";

export type { HttpErrorBody, HttpErrorCode };

/** HTTP paths served by the agent service. */
export const paths = {
  health: "/health",
  mcp: "/mcp",
  chat: "/chat",
  stats: "/stats",
} as const;

/** Largest chat request body accepted, in bytes. */
export const maxChatBodyBytes = 64 * 1024;

/** User-facing messages of the HTTP-layer refusals, safe to show as-is. */
export const httpErrorMessages = {
  rateLimited: "Too many requests. Please wait a moment and try again.",
  dailyQuota:
    "You've asked the agent a lot today, so it's resting for you until tomorrow. You can still read everything on this page or contact Alberto directly.",
  statsUnavailable: "Usage stats are unavailable.",
  /** The deep health check failed; its reason is in the logs, not the answer. */
  unhealthy: "The agent isn't ready to serve.",
  mcpMethod: "Method not allowed. This server only answers POST.",
  notJson: "The request's content type must be application/json.",
  otherOrigin: "The chat only answers requests from its own site.",
  unsignedAnswer:
    "An earlier answer in this conversation is missing its signature or was changed, so the agent can't continue it. Reload the page to start a new conversation.",
  dailyBudget:
    "The agent has used up its budget for today, so it's resting until tomorrow. You can still read everything on this page or contact Alberto directly.",
  spendCap:
    "The agent has used up its budget for this month, so it's resting until next month. You can still read everything on this page or contact Alberto directly.",
} as const;

/** How the chat refuses a request that one of these limits has no room for, and the outcome it counts as. */
const spendRefusals = {
  spend_cap: { outcome: "http_503", code: "unavailable", message: httpErrorMessages.spendCap },
  daily_budget: {
    outcome: "daily_budget_reached",
    code: "daily_budget_reached",
    message: httpErrorMessages.dailyBudget,
  },
} as const;

/**
 * Everything the service depends on, all required: production builds them
 * from the configuration (`compose.ts`), tests from the memory adapters and
 * the fake model (`test-deps.ts`).
 */
export type AppDeps = {
  toolset: Toolset;
  /** `null` when no model is configured: the chat answers 503. */
  modelClient: ModelClient | null;
  /** Browser origins allowed to call the chat endpoint. */
  allowedOrigins: string[];
  chatLimits: ChatLimits;
  /** Signs the chat's answers and checks the earlier ones a request sends back. */
  answerSigner: AnswerSigner;
  /**
   * Per-IP limits: in the shared store when `AGENT_STORE` selects one, else
   * in memory, per instance (`rate-limit.ts`).
   */
  chatRateLimiter: RateLimiter;
  /**
   * The chat's global ceiling, apart from its per-IP limit: the route counts
   * a request against it only once the request is known to be valid.
   */
  chatGlobalCeiling: RateLimiter;
  mcpRateLimiter: RateLimiter;
  /** Its own limit and ceiling, so polling `/stats` never uses up `/mcp`'s. */
  statsRateLimiter: RateLimiter;
  /** Monthly spend cap on the model, with the daily budget; shared or in memory like the limits (`spend-cap.ts`). */
  spendCap: SpendCap;
  /** Per-key daily spend quota on `/chat`; shared or in memory like the limits (`daily-quota.ts`). */
  dailyQuota: DailyQuota;
  /** Weekly usage aggregates served by `/stats`; in the same store (`usage.ts`). */
  usage: UsageRecorder;
  /** Notes the provider's own spend limit, for its alert event; in the same store (`provider-limit.ts`). */
  providerLimit: ProviderLimitWatch;
  /** Key for the `/chat` and `/stats` rate limits: the client IP, or its `/64` for IPv6, in production. */
  rateLimitKey: (c: Context) => string;
  /** Key for the `/mcp` rate limit: the client IP (or its `/64`), through the Hosting rewrite too. */
  mcpRateLimitKey: (c: Context) => string;
  /**
   * Whether a `/mcp` request's right-most hop is a Google address outside the
   * user-triggered fetchers ranges: the sign the ranges snapshot is stale.
   */
  isUnknownGoogleHop: (c: Context) => boolean;
  /** What `/health?deep=1` checks: one store read and the required production config (`health.ts`). */
  deepHealth: DeepHealthCheck;
  /** In memory, one window for all clients, so the deep check can't run up store reads. */
  deepHealthRateLimiter: RateLimiter;
};

const jsonError = (
  c: Context,
  status: 400 | 403 | 413 | 415 | 429 | 503,
  error: HttpErrorBody["error"],
) => c.json<HttpErrorBody>({ error }, status);

/**
 * A JSON-RPC error, as `/mcp` answers whatever it refuses before the MCP
 * server runs, so MCP clients can surface it. `data.code` is the HTTP error
 * code the chat would use.
 */
const jsonRpcError = (
  c: Context,
  status: 405 | 429 | 503,
  code: number,
  message: string,
  data: { code: HttpErrorCode; retryAfterSeconds?: number },
) => c.json({ jsonrpc: "2.0", id: null, error: { code, message, data } }, status);

/** The `429` of `/health?deep=1` and `/stats`, once `overLimit` has set `Retry-After`. */
const refuseRateLimited = (c: Context) =>
  jsonError(c, 429, { code: "rate_limited", message: httpErrorMessages.rateLimited });

/** How each route answers an error it didn't handle, in its own error contract. */
const unhandledErrorResponders: Record<string, (c: Context) => Response> = {
  [paths.chat]: (c) => {
    logUnrecordedChat(503);
    return jsonError(c, 503, { code: "unavailable", message: errorMessages.unavailable });
  },
  [paths.mcp]: (c) =>
    jsonRpcError(c, 503, -32603, errorMessages.unavailable, { code: "unavailable" }),
  [paths.stats]: (c) =>
    jsonError(c, 503, { code: "unavailable", message: httpErrorMessages.statsUnavailable }),
};

const unhandledErrorFallback = (c: Context) =>
  jsonError(c, 503, { code: "unavailable", message: errorMessages.unavailable });

/** How an endpoint words a rate limit's refusal in its protocol. */
type RefuseRateLimited = (c: Context, retryAfterSeconds: number) => Response | Promise<Response>;

/**
 * Counts the request under `key`: nothing when `limiter` allows it, else the
 * answer of `refuse`, with `Retry-After` set. The limiters are in memory (ADR
 * 0003, amendment), so there is no store to fail here and no policy for it.
 */
async function overLimit(
  c: Context,
  limiter: RateLimiter,
  key: string,
  refuse: RefuseRateLimited,
): Promise<Response | undefined> {
  const decision = await limiter.hit(key);
  if (decision.allowed) return undefined;
  c.header("Retry-After", String(decision.retryAfterSeconds));
  return refuse(c, decision.retryAfterSeconds);
}

/** Per-client rate limit, as a middleware. */
function rateLimit(
  limiter: RateLimiter,
  rateLimitKey: (c: Context) => string,
  refuse: RefuseRateLimited,
): MiddlewareHandler {
  return async (c, next) => (await overLimit(c, limiter, rateLimitKey(c), refuse)) ?? next();
}

/** The usage of a chat request refused before any model call. */
const nothingSpent = { inputTokens: 0, outputTokens: 0 };

/** Whether a chat request says it's a check question, so the usage stats leave it out. */
const isCheckQuestion = (c: Context) => c.req.header(checkQuestionHeader) !== undefined;

/** Notes when a chat request arrived, in its context, for its latency (`usage.ts`). */
const markChatStart = createMiddleware<{ Variables: { chatStartedAt: number } }>(async (c, next) => {
  c.set("chatStartedAt", performance.now());
  await next();
});

/**
 * Hands `work` to the request's execution context: the server (`server.ts`)
 * resolves the request's handler only once it's done. Without a context
 * (`app.request` in a test) nothing waits for it.
 */
function waitUntil(c: Context, work: Promise<unknown>) {
  let ctx;
  try {
    ctx = c.executionCtx;
  } catch {
    return;
  }
  ctx.waitUntil(work);
}

/**
 * Logs a chat request the usage stats don't record: refused as invalid
 * (`400`, `403`, `413`, `415`), or failed closed on a store error (`503`). Every other one
 * is logged as it's recorded (`usage.ts`).
 */
function logUnrecordedChat(status: 400 | 403 | 413 | 415 | 503) {
  logChatRequest({ outcome: `http_${status}` });
}

/** Whether the request declares a JSON body; parameters such as a charset are fine. */
const isJson = (c: Context) =>
  c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() === "application/json";

/**
 * The conversation in the body, as the chat agent reads it and with its
 * answer's place, or the `400` that refuses it: malformed, or an earlier
 * answer unsigned, changed or out of its place.
 */
async function parseChatRequest(
  c: Context,
  answerSigner: AnswerSigner,
): Promise<VerifiedConversation | Response> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return jsonError(c, 400, { code: "invalid_request", message: "Request body must be JSON." });
  }
  const parsed = chatRequestSchema.safeParse(body);
  if (!parsed.success) {
    return jsonError(c, 400, { code: "invalid_request", message: z.prettifyError(parsed.error) });
  }
  const conversation = answerSigner.verify(parsed.data.messages);
  if (!conversation) {
    return jsonError(c, 400, { code: "invalid_request", message: httpErrorMessages.unsignedAnswer });
  }
  return conversation;
}

export function createApp(deps: AppDeps): Hono {
  const {
    toolset,
    modelClient,
    allowedOrigins,
    chatLimits,
    answerSigner,
    chatRateLimiter,
    chatGlobalCeiling,
    mcpRateLimiter,
    statsRateLimiter,
    spendCap,
    dailyQuota,
    usage,
    providerLimit,
    rateLimitKey,
    mcpRateLimitKey,
    isUnknownGoogleHop,
    deepHealth,
    deepHealthRateLimiter,
  } = deps;
  // One agent for every chat request: its estimate and its run share the
  // toolset, limits and system prompt.
  const chatAgent = modelClient
    ? createChatAgent({
        model: watchingProviderLimit(modelClient, providerLimit),
        toolset,
        limits: chatLimits,
      })
    : null;
  /** Records a chat request refused before streaming. */
  const recordRefusal = (c: Context, outcome: ChatOutcome) =>
    usage.recordChat({ outcome, checkQuestion: isCheckQuestion(c) });
  /** The chat's `429`, from its per-IP limit and its global ceiling alike, once `Retry-After` is set. */
  const refuseChatRateLimited = async (c: Context, retryAfterSeconds: number) => {
    await recordRefusal(c, "http_429");
    return jsonError(c, 429, {
      code: "rate_limited",
      message: httpErrorMessages.rateLimited,
      retryAfterSeconds,
    });
  };
  const app = new Hono();

  // Every request gets an id, echoed in `X-Request-Id`, that tags each line
  // logged while serving it (`log.ts`), its stream and store writes included.
  app.use(async (c, next) => {
    const requestId = randomUUID();
    c.header("X-Request-Id", requestId);
    await withRequestId(requestId, next);
  });

  // Liveness only, unless `?deep=1` asks for the deep check (`health.ts`),
  // which the post-deploy smoke check runs on the candidate revision. Each
  // deep check reads the store, so they share one in-memory window.
  app.get(
    paths.health,
    async (c, next) => (c.req.query("deep") === "1" ? next() : c.json({ status: "ok" })),
    rateLimit(deepHealthRateLimiter, () => globalKey, refuseRateLimited),
    async (c) => {
      const report = await deepHealth.check();
      if (!report.healthy) {
        return jsonError(c, 503, { code: "unavailable", message: httpErrorMessages.unhealthy });
      }
      return c.json({ status: "ok" });
    },
  );

  // Public usage aggregates (no content, no IPs), read by the site from any
  // origin. Under its own per-IP limit and global ceiling.
  app.use(paths.stats, cors({ origin: "*", allowMethods: ["GET"] }));
  app.get(
    paths.stats,
    rateLimit(statsRateLimiter, rateLimitKey, refuseRateLimited),
    async (c) => {
      try {
        const body = await usage.stats();
        c.header("Cache-Control", "public, max-age=300");
        return c.json(body);
      } catch (error) {
        logStoreError("usage_stats", "Usage: could not read the stats", error);
        return jsonError(c, 503, {
          code: "unavailable",
          message: httpErrorMessages.statsUnavailable,
        });
      }
    },
  );

  // Public, read-only MCP server: any origin may call it, nothing uses cookies.
  app.use(
    paths.mcp,
    cors({
      origin: "*",
      allowMethods: ["POST", "OPTIONS"],
      allowHeaders: ["Content-Type", "MCP-Protocol-Version"],
      exposeHeaders: ["Retry-After"],
    }),
  );

  // The server is stateless and answers in JSON: it has no stream for a `GET`
  // to open and no session for a `DELETE` to end. Refused before anything is
  // counted, as MCP clients may try a `GET` each time they connect.
  app.use(paths.mcp, async (c, next) => {
    if (c.req.method === "POST") return next();
    c.header("Allow", "POST");
    return jsonRpcError(c, 405, -32000, httpErrorMessages.mcpMethod, { code: "invalid_request" });
  });

  // Counted before the limit: if Hosting's peer has left the fetchers ranges,
  // its visitors share one key, so most of them are refused. Only the count.
  app.use(paths.mcp, async (c, next) => {
    if (isUnknownGoogleHop(c)) usage.countUnknownGoogleHop();
    await next();
  });

  // Per-IP limit. Answered as a JSON-RPC error so MCP clients can surface it.
  app.use(
    paths.mcp,
    rateLimit(mcpRateLimiter, mcpRateLimitKey, (c, retryAfterSeconds) =>
      jsonRpcError(c, 429, -32000, httpErrorMessages.rateLimited, {
        code: "rate_limited",
        retryAfterSeconds,
      }),
    ),
  );

  // Stateless Streamable HTTP: a fresh server and transport per request, so
  // any Cloud Run instance can answer any request and nothing is kept in
  // memory between them.
  app.post(paths.mcp, async (c) => {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = createMcpServer(toolset);
    await server.connect(transport);
    // Counted alongside the answer, and awaited: a due batch is written
    // inside this request, while it has the CPU. The recorder never throws.
    const [res] = await Promise.all([transport.handleRequest(c.req.raw), usage.recordMcp()]);
    return res;
  });

  // The chat spends model tokens, so only the site's own origins may call it
  // from a browser. CORS alone only hides the answer from another site's page:
  // the content type and `Origin` checks below are what refuse its request.
  app.use(
    paths.chat,
    cors({
      origin: (origin) => (allowedOrigins.includes(origin) ? origin : null),
      allowMethods: ["POST", "OPTIONS"],
      allowHeaders: ["Content-Type"],
      // The chat UI reads it on a 429.
      exposeHeaders: ["Retry-After"],
      maxAge: 600,
    }),
  );

  app.post(
    paths.chat,
    markChatStart,
    // Counted before anything else, so invalid requests count too.
    rateLimit(chatRateLimiter, rateLimitKey, refuseChatRateLimited),
    // A page on another site can send any other content type without a preflight.
    async (c, next) => {
      if (isJson(c)) return next();
      logUnrecordedChat(415);
      return jsonError(c, 415, { code: "invalid_request", message: httpErrorMessages.notJson });
    },
    // Browsers always send `Origin` on a cross-origin POST. Scripts may leave it
    // out, or forge it: this keeps other sites' pages out and authenticates nobody.
    async (c, next) => {
      const origin = c.req.header("Origin");
      if (origin === undefined || allowedOrigins.includes(origin)) return next();
      logUnrecordedChat(403);
      return jsonError(c, 403, { code: "invalid_request", message: httpErrorMessages.otherOrigin });
    },
    bodyLimit({
      maxSize: maxChatBodyBytes,
      onError: (c) => {
        logUnrecordedChat(413);
        return jsonError(c, 413, { code: "invalid_request", message: "Request body is too large." });
      },
    }),
    async (c) => {
      const conversation = await parseChatRequest(c, answerSigner);
      if (conversation instanceof Response) {
        logUnrecordedChat(400);
        return conversation;
      }
      // Counted after validation, so invalid requests take no room from other
      // visitors, and before the quota's reservation, so the ceiling bounds
      // the store operations a flood can cause.
      const refused = await overLimit(c, chatGlobalCeiling, globalKey, refuseChatRateLimited);
      if (refused) return refused;
      const { messages } = conversation;
      if (!chatAgent) {
        await recordRefusal(c, "http_503");
        return jsonError(c, 503, { code: "unavailable", message: errorMessages.unavailable });
      }
      // Reserve the most this request can cost while it runs, against the
      // key's daily quota and then the month's spend cap with the daily budget
      // (see spend-holds.ts).
      // The quota first: its document is the key's own, so a key over it
      // never touches the month's shared one.
      const worstCase = chatAgent.worstCaseUsage(messages);
      const quota = await dailyQuota.reserve(rateLimitKey(c), worstCase);
      if (quota.exceeded) {
        await recordRefusal(c, "http_429");
        c.header("Retry-After", String(quota.retryAfterSeconds));
        return jsonError(c, 429, {
          code: "rate_limited",
          message: httpErrorMessages.dailyQuota,
          retryAfterSeconds: quota.retryAfterSeconds,
          resetsAt: quota.resetsAt,
        });
      }
      // Whether the spend cap or the daily budget refuses, or their store
      // throws, the quota's hold is settled first, with nothing spent: a
      // request that never runs mustn't keep it until it expires, and then be
      // charged its worst case. The error then reaches `app.onError`, which
      // answers `503`.
      let spend: SpendCapStatus;
      try {
        spend = await spendCap.reserve(worstCase);
      } catch (error) {
        await quota.reservation.settle(nothingSpent);
        throw error;
      }
      if (spend.exhausted) {
        await quota.reservation.settle(nothingSpent);
        const { outcome, ...error } = spendRefusals[spend.limit];
        await recordRefusal(c, outcome);
        return jsonError(c, 503, { ...error, resetsAt: spend.resetsAt });
      }

      // A closed connection aborts the model call, so nobody pays for an
      // answer no one reads.
      const abort = new AbortController();
      const stop = () => abort.abort();
      c.req.raw.signal.addEventListener("abort", stop, { once: true });
      // The answer is signed as it ends, so it can come back in the next
      // chat request (answer-signing.ts).
      const events = answerSigner.signEvents(conversation.next, meteredChat(messages, {
        agent: chatAgent,
        reservation: combineReservations(quota.reservation, spend.reservation),
        usage,
        startedAt: c.get("chatStartedAt"),
        checkQuestion: isCheckQuestion(c),
        signal: abort.signal,
      }));
      // The request's handler resolves only once the run is drained, so an
      // abandoned chat is charged and settled inside its request.
      let drained!: () => void;
      waitUntil(c, new Promise<void>((resolve) => (drained = resolve)));
      return streamSSE(c, async (stream) => {
        stream.onAbort(stop);
        // Drained to the end even once the visitor has left: every model call
        // is paid for, and the metered chat records it when the run ends.
        try {
          for await (const event of events) {
            if (stream.aborted) continue;
            try {
              await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
            } catch {
              stop();
            }
          }
        } finally {
          drained();
        }
      });
    },
  );

  // Whatever a route didn't handle (a store failing where the route fails
  // closed, or a bug) is answered in that route's error contract, never as
  // Hono's plain-text 500. The CORS headers set before the error stay on.
  app.onError((error, c) => {
    logEvent("ERROR", "unhandled_error", `Unhandled error on ${c.req.method} ${c.req.path}`, {
      method: c.req.method,
      route: c.req.path,
      error: describeError(error),
      stack: error.stack,
    });
    return (unhandledErrorResponders[c.req.path] ?? unhandledErrorFallback)(c);
  });

  return app;
}
