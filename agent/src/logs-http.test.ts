// Structured logs and alert events, observed through the HTTP app: requests
// go in, the JSON lines the agent writes to stdout/stderr come out.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp, paths, type AppDeps } from "./app";
import { createGuardrails } from "./compose";
import { loadConfig } from "./config";
import { createMemoryDocumentStore, type DocumentStore } from "./document-store";
import { createFakeModel, type ScriptedResponse } from "./fake-model";
import { createMemoryRateLimiter } from "./rate-limit";
import { ModelUnavailableError } from "./model";
import { createProviderLimitWatch } from "./provider-limit";
import { listen, type RunningServer } from "./server";
import { createStoreSpendCap } from "./spend-cap";
import { testAppDeps } from "./test-deps";
import { createUsageRecorder } from "./usage";
import { createToolset, siteContent, ToolInputError, type Toolset } from "./tools";

let server: RunningServer | undefined;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const origin = "https://albertocarbonell.dev";
const unlimited = createMemoryRateLimiter({ limit: 1000, windowMs: 60_000 });

async function start(deps: Partial<AppDeps> = {}) {
  server = await listen(createApp(testAppDeps(deps)), 0);
  return server.url;
}

/** Every line logged so far, to stdout or stderr, in the order written. */
function loggedLines(): string[] {
  return [vi.mocked(console.log), vi.mocked(console.error)]
    .flatMap(({ mock }) =>
      mock.calls.map((args, i) => ({ order: mock.invocationCallOrder[i], line: args.map(String).join(" ") })),
    )
    .sort((a, b) => a.order - b.order)
    .map(({ line }) => line);
}

/** The structured events logged so far, optionally only those named `event`. */
function loggedEvents(event?: string): Record<string, unknown>[] {
  return loggedLines()
    .flatMap((line) => {
      try {
        const parsed: unknown = JSON.parse(line);
        return parsed && typeof parsed === "object" ? [parsed as Record<string, unknown>] : [];
      } catch {
        return [];
      }
    })
    .filter((entry) => event === undefined || entry.event === event);
}

async function chat(url: string, content = "Who is Alberto?", headers: Record<string, string> = {}) {
  const res = await fetch(new URL(paths.chat, url), {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, ...headers },
    body: JSON.stringify({ messages: [{ role: "user", content }] }),
  });
  return { status: res.status, requestId: res.headers.get("x-request-id"), body: await res.text() };
}

describe("the chat request log line", () => {
  it("logs one line per streamed request: outcome, tokens, cost, latency and model calls", async () => {
    const script: ScriptedResponse[] = [
      {
        toolCalls: [{ id: "t1", name: "get_projects", input: {} }],
        usage: { inputTokens: 1000, outputTokens: 50 },
      },
      { text: "He builds things.", usage: { inputTokens: 1200, outputTokens: 100 } },
    ];
    const url = await start({ modelClient: createFakeModel(script) });

    const res = await chat(url);

    expect(res.status).toBe(200);
    const lines = loggedEvents("chat_request");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      severity: "INFO",
      requestId: res.requestId,
      outcome: "end_turn",
      inputTokens: 2200,
      outputTokens: 150,
      modelCalls: 2,
    });
    // The default model's list prices: $0.10 in, $0.50 out per million tokens.
    expect(lines[0].costUsd).toBeCloseTo(0.000295, 9);
    expect(lines[0].totalMs).toEqual(expect.any(Number));
    expect(lines[0].firstTextMs).toEqual(expect.any(Number));
    expect(res.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("logs one line for a request refused before streaming, or malformed", async () => {
    const url = await start({ chatRateLimiter: createMemoryRateLimiter({ limit: 4, windowMs: 60_000 }) });

    const malformed = await fetch(new URL(paths.chat, url), {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: "{",
    });
    const notJson = await chat(url, undefined, { "Content-Type": "text/plain" });
    const otherSite = await chat(url, undefined, { Origin: "https://evil.example" });
    await chat(url); // the fake model has nothing scripted: an internal error
    const refused = await chat(url);

    expect(malformed.status).toBe(400);
    expect(notJson.status).toBe(415);
    expect(otherSite.status).toBe(403);
    expect(refused.status).toBe(429);
    const lines = loggedEvents("chat_request");
    expect(lines.map((line) => line.outcome)).toEqual([
      "http_400",
      "http_415",
      "http_403",
      "error:internal",
      "http_429",
    ]);
    expect(lines[0]).toMatchObject({ requestId: malformed.headers.get("x-request-id"), modelCalls: 0 });
    expect(lines[4]).toMatchObject({
      requestId: refused.requestId,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      modelCalls: 0,
    });
  });
});

describe("what the logs never carry", () => {
  it("has no message content, client IP or contact email in any line", async () => {
    const email = "someone@example.com";
    const ip = "203.0.113.7";
    const question = "What does Alberto do on weekends?";
    const answer = "He hikes.";
    const url = await start({
      toolset: createToolset({ ...siteContent, contactEmail: email }),
      modelClient: createFakeModel([
        { toolCalls: [{ id: "t1", name: "get_contact", input: {} }], usage: { inputTokens: 10, outputTokens: 5 } },
        { text: answer, usage: { inputTokens: 20, outputTokens: 5 } },
        { error: new Error("model exploded"), usage: { inputTokens: 1, outputTokens: 0 } },
      ]),
    });

    const answered = await chat(url, question, { "X-Forwarded-For": ip });
    await chat(url, question, { "X-Forwarded-For": ip });
    await fetch(new URL(paths.stats, url), { headers: { "X-Forwarded-For": ip } });

    expect(answered.body).toContain(email); // the tool result did stream back
    const logged = loggedLines().join("\n");
    expect(loggedEvents("chat_request")).toHaveLength(2);
    expect(logged).not.toContain(email);
    expect(logged).not.toContain(ip);
    expect(logged).not.toContain(question);
    expect(logged).not.toContain(answer);
  });
});

describe("a tool that fails over MCP", () => {
  /** What an MCP client gets for a call to a tool that throws `error`. */
  async function callFailingTool(error: Error) {
    const toolset: Toolset = {
      // Any input is valid: the SDK would refuse the rest before the tool runs.
      list: () => [
        {
          name: "get_weather",
          title: "Weather",
          description: "A tool that always fails.",
          inputSchema: z.looseObject({}),
          outputSchema: z.object({ sky: z.string() }),
          run: () => ({ sky: "clear" }),
        },
      ],
      call: () => {
        throw error;
      },
    };
    const url = await start({ toolset });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(paths.mcp, url)));
    try {
      return await client.callTool({ name: "get_weather", arguments: { city: "Valencia" } });
    } finally {
      await client.close();
    }
  }

  it("logs mcp_tool_failed for a bug, and gives the caller a fixed message", async () => {
    const result = await callFailingTool(new Error("distinctive-barometer-message"));

    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "Something went wrong on the server. Please try again later." }],
    });
    expect(loggedEvents("mcp_tool_failed")).toEqual([
      {
        severity: "ERROR",
        event: "mcp_tool_failed",
        message: expect.any(String),
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        tool: "get_weather",
        error: "Error: distinctive-barometer-message",
        stack: expect.stringContaining("distinctive-barometer-message\n    at "),
      },
    ]);
  });

  it("gives the caller an input error's own message, and doesn't log it", async () => {
    const result = await callFailingTool(new ToolInputError("Invalid input: city must be a port"));

    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "Invalid input: city must be a port" }],
    });
    expect(loggedEvents("mcp_tool_failed")).toEqual([]);
  });
});

describe("store failure events", () => {
  /** A memory store that fails every update while `down` is set. */
  function flakyStore() {
    const store = createMemoryDocumentStore();
    const flaky: DocumentStore & { down: boolean } = {
      down: false,
      update: (path, change) =>
        flaky.down ? Promise.reject(new Error("store unreachable")) : store.update(path, change),
    };
    return flaky;
  }

  it("logs store_unavailable once when the store starts failing, and store_recovered once it works again", async () => {
    const store = flakyStore();
    // Each call finds `/stats`' snapshot stale, so it reaches the store.
    vi.useFakeTimers({ toFake: ["Date"] });
    // More /stats calls than the default per-IP limit allows.
    const url = await start(
      createGuardrails(store, loadConfig({ RATE_LIMIT_STATS_PER_MINUTE: "10", RATE_LIMIT_STATS_GLOBAL_PER_MINUTE: "10" })),
    );
    const stats = () => {
      vi.setSystemTime(Date.now() + 10_000);
      return fetch(new URL(paths.stats, url));
    };

    await stats();
    store.down = true;
    await stats();
    await stats();
    const closed = await chat(url);
    store.down = false;
    await stats();
    await stats();
    store.down = true;
    await stats();

    const events = loggedEvents().filter((e) => String(e.event).startsWith("store_"));
    expect(events.filter((e) => e.event !== "store_error").map((e) => e.event)).toEqual([
      "store_unavailable",
      "store_recovered",
      "store_unavailable",
    ]);
    expect(events.find((e) => e.event === "store_unavailable")).toMatchObject({
      severity: "ERROR",
      collection: "usage",
      error: "Error: store unreachable",
    });
    // The chat failed closed, and still logged its request line.
    expect(closed.status).toBe(503);
    expect(loggedEvents("chat_request")).toEqual([
      expect.objectContaining({ requestId: closed.requestId, outcome: "http_503", modelCalls: 0 }),
    ]);
    // Each failure is still logged on its own, tagged with its request.
    expect(events.filter((e) => e.event === "store_error").length).toBeGreaterThanOrEqual(3);
    expect(events.filter((e) => e.event === "store_error").every((e) => typeof e.requestId === "string")).toBe(true);
  });
});

/** A clock the test moves by hand. */
function clock(iso: string) {
  let t = Date.parse(iso);
  return { now: () => t, set: (next: string) => (t = Date.parse(next)) };
}

describe("spend alert events", () => {
  // $1 per output token, nothing for input; each answer spends $2 of a $10
  // spend cap (all of which may go in a day), and reserves its worst case of
  // $2 while it runs.
  const pricing = { inputUsdPerMTok: 0, outputUsdPerMTok: 1_000_000 };
  const chatLimits = { maxModelCalls: 1, maxTokens: 2, maxRequestTokens: 2 };
  const answer: ScriptedResponse = { text: "Hi.", usage: { inputTokens: 10, outputTokens: 2 } };

  async function startSpending(time: ReturnType<typeof clock>, store = createMemoryDocumentStore()) {
    return start({
      chatLimits,
      chatRateLimiter: unlimited,
      chatGlobalCeiling: unlimited,
      modelClient: createFakeModel(Array.from({ length: 20 }, () => answer)),
      spendCap: createStoreSpendCap({ store, capUsd: 10, dailyBudgetUsd: 10, pricing, now: time.now }),
    });
  }

  it("logs spend_threshold once at 50% and once at 80% of the cap, whatever the requests after", async () => {
    const url = await startSpending(clock("2026-11-05T12:00:00Z"));

    for (let i = 0; i < 5; i++) expect((await chat(url)).status).toBe(200); // $2 … $10

    const events = loggedEvents("spend_threshold");
    expect(events).toEqual([
      expect.objectContaining({
        severity: "WARNING",
        thresholdPercent: 50,
        month: "2026-11",
        spentUsd: 6,
        capUsd: 10,
      }),
      expect.objectContaining({ severity: "WARNING", thresholdPercent: 80, spentUsd: 8 }),
    ]);
    expect(typeof events[0].requestId).toBe("string");
  });

  it("logs spend_cap_reached once, with the reopening date, when the cap first closes the chat", async () => {
    const url = await startSpending(clock("2026-11-05T12:00:00Z"));
    for (let i = 0; i < 5; i++) await chat(url);

    const refused = [await chat(url), await chat(url), await chat(url)];

    expect(refused.map((r) => r.status)).toEqual([503, 503, 503]);
    expect(loggedEvents("spend_cap_reached")).toEqual([
      expect.objectContaining({
        severity: "ERROR",
        month: "2026-11",
        spentUsd: 10,
        capUsd: 10,
        resetsAt: "2026-12-01T00:00:00.000Z",
        requestId: refused[0].requestId,
      }),
    ]);
  });

  it("holds once-per-crossing across instances and cold starts (the state is in the shared store)", async () => {
    const store = createMemoryDocumentStore();
    const time = clock("2026-11-05T12:00:00Z");
    let url = await startSpending(time, store);
    for (let i = 0; i < 3; i++) await chat(url); // $6: past 50%

    // A cold start: a fresh app on the same store.
    await server?.close();
    url = await startSpending(time, store);
    await chat(url); // $8: past 80%
    await chat(url); // $10
    await chat(url); // closed

    await server?.close();
    url = await startSpending(time, store);
    await chat(url); // still closed

    expect(loggedEvents("spend_threshold").map((e) => e.thresholdPercent)).toEqual([50, 80]);
    expect(loggedEvents("spend_cap_reached")).toHaveLength(1);
  });

  it("fires again in a new month, which starts from nothing", async () => {
    const time = clock("2026-11-30T23:00:00Z");
    const url = await startSpending(time);
    for (let i = 0; i < 6; i++) await chat(url);

    time.set("2026-12-01T00:30:00Z");
    for (let i = 0; i < 6; i++) await chat(url);

    expect(loggedEvents("spend_threshold").map((e) => `${e.month} ${e.thresholdPercent}`)).toEqual([
      "2026-11 50",
      "2026-11 80",
      "2026-12 50",
      "2026-12 80",
    ]);
    expect(loggedEvents("spend_cap_reached").map((e) => e.resetsAt)).toEqual([
      "2026-12-01T00:00:00.000Z",
      "2027-01-01T00:00:00.000Z",
    ]);
  });
});

describe("provider limit events", () => {
  const limited = (): ScriptedResponse => ({
    error: new ModelUnavailableError("Claude is unavailable", { reason: "provider_limit" }),
  });
  const overloaded = (): ScriptedResponse => ({
    error: new ModelUnavailableError("Claude is unavailable", { reason: "capacity" }),
  });
  const answered = (): ScriptedResponse => ({ text: "Hi.", usage: { inputTokens: 10, outputTokens: 2 } });

  function startWatching(script: ScriptedResponse[], store = createMemoryDocumentStore()) {
    const time = clock("2026-11-05T12:00:00Z");
    return start({
      chatRateLimiter: unlimited,
      chatGlobalCeiling: unlimited,
      modelClient: createFakeModel(script),
      providerLimit: createProviderLimitWatch({ store, now: time.now }),
    });
  }

  it("logs provider_limit once while the limit lasts, and provider_limit_cleared once a call succeeds", async () => {
    const url = await startWatching([limited(), limited(), overloaded(), answered(), answered(), limited()]);

    const responses = [];
    for (let i = 0; i < 6; i++) responses.push(await chat(url));

    // The visitor still sees the stream's usual "unavailable" error.
    expect(responses[0].body).toMatch(/"code":"unavailable"/);
    const events = loggedEvents().filter((e) => String(e.event).startsWith("provider_limit"));
    expect(events.map((e) => e.event)).toEqual(["provider_limit", "provider_limit_cleared", "provider_limit"]);
    expect(events[0]).toMatchObject({
      severity: "ERROR",
      month: "2026-11",
      requestId: responses[0].requestId,
    });
  });

  it("holds across a cold start: the state is in the month's spend document", async () => {
    const store = createMemoryDocumentStore();
    await startWatching([limited()], store).then((url) => chat(url));
    await server?.close();

    const url = await startWatching([limited(), answered()], store);
    await chat(url);
    await chat(url);

    expect(loggedEvents().filter((e) => String(e.event).startsWith("provider_limit")).map((e) => e.event)).toEqual([
      "provider_limit",
      "provider_limit_cleared",
    ]);
  });
});

describe("chat error rate events", () => {
  const ok = (): ScriptedResponse => ({ text: "Hi.", usage: { inputTokens: 10, outputTokens: 2 } });
  const broken = (): ScriptedResponse => ({ error: new Error("boom") });
  const pricing = { inputUsdPerMTok: 1, outputUsdPerMTok: 5 };

  /** The app with a 20% error-rate alert over at least 5 streamed requests. */
  function startCounting(script: ScriptedResponse[], time: ReturnType<typeof clock>, store = createMemoryDocumentStore()) {
    return start({
      chatRateLimiter: unlimited,
      chatGlobalCeiling: unlimited,
      modelClient: createFakeModel(script),
      usage: createUsageRecorder({
        store,
        pricing,
        now: time.now,
        errorRateAlert: { threshold: 0.2, minRequests: 5 },
        // Every request writes its batch, so each crossing is logged by the request that caused it.
        flushEveryMs: 0,
      }),
    });
  }

  const rateEvents = () =>
    loggedEvents().filter((e) => String(e.event).startsWith("chat_error_rate"));

  it("logs chat_error_rate once when the last hour's error rate passes the threshold", async () => {
    const time = clock("2026-11-05T12:00:00Z");
    const url = await startCounting([ok(), ok(), ok(), ok(), broken(), broken(), broken(), broken()], time);

    for (let i = 0; i < 5; i++) await chat(url); // 1 error in 5: 20%, not above
    expect(rateEvents()).toEqual([]);

    time.set("2026-11-05T12:20:00Z");
    const crossing = await chat(url); // 2 in 6
    await chat(url);
    await chat(url);

    expect(rateEvents()).toEqual([
      expect.objectContaining({
        event: "chat_error_rate",
        severity: "ERROR",
        requestId: crossing.requestId,
        windowMinutes: 60,
        streamed: 6,
        errors: 2,
        errorRate: 2 / 6,
        threshold: 0.2,
      }),
    ]);
  });

  it("logs chat_error_rate_recovered once the rate is back under, then fires on the next crossing", async () => {
    const time = clock("2026-11-05T12:00:00Z");
    const store = createMemoryDocumentStore();
    const script = [...Array.from({ length: 5 }, broken), ...Array.from({ length: 5 }, ok), ...Array.from({ length: 5 }, broken)];
    let url = await startCounting(script.slice(0, 5), time, store);
    for (let i = 0; i < 5; i++) await chat(url);

    // A cold start mid-outage doesn't fire again: the state is in the week's document.
    await server?.close();
    url = await startCounting([broken(), ...script.slice(5)], time, store);
    await chat(url);
    expect(rateEvents().map((e) => e.event)).toEqual(["chat_error_rate"]);

    // An hour later the errors are out of the window.
    time.set("2026-11-05T13:10:00Z");
    for (let i = 0; i < 5; i++) await chat(url);
    for (let i = 0; i < 5; i++) await chat(url);

    expect(rateEvents().map((e) => e.event)).toEqual([
      "chat_error_rate",
      "chat_error_rate_recovered",
      "chat_error_rate",
    ]);
  });

  it("keeps the last hour across the week's boundary (Monday 00:00 UTC)", async () => {
    const time = clock("2026-11-08T23:55:00Z"); // Sunday, ISO week 45
    const url = await startCounting(Array.from({ length: 5 }, broken), time);
    for (let i = 0; i < 4; i++) await chat(url); // 4 of the 5 requests the hour needs
    expect(rateEvents()).toEqual([]);

    time.set("2026-11-09T00:05:00Z"); // Monday, week 46
    await chat(url);

    expect(rateEvents()).toEqual([
      expect.objectContaining({ event: "chat_error_rate", week: "2026-W46", streamed: 5, errors: 5 }),
    ]);
  });

  it("doesn't fire again for an outage that goes on past the week's boundary, and recovers in the new week", async () => {
    const time = clock("2026-11-08T23:50:00Z");
    const url = await startCounting(
      [...Array.from({ length: 6 }, broken), ...Array.from({ length: 30 }, ok)],
      time,
    );
    for (let i = 0; i < 5; i++) await chat(url);
    expect(rateEvents().map((e) => e.event)).toEqual(["chat_error_rate"]);

    time.set("2026-11-09T00:05:00Z");
    await chat(url); // still failing: the alert is already in effect
    expect(rateEvents().map((e) => e.event)).toEqual(["chat_error_rate"]);

    for (let i = 0; i < 30; i++) await chat(url); // 6 errors in 36: under 20%
    expect(rateEvents().map((e) => e.event)).toEqual([
      "chat_error_rate",
      "chat_error_rate_recovered",
    ]);
  });

  it("counts only streamed requests: refusals before streaming don't move the rate", async () => {
    const time = clock("2026-11-05T12:00:00Z");
    server = await listen(
      createApp(
        testAppDeps({
          chatRateLimiter: createMemoryRateLimiter({ limit: 1, windowMs: 60_000 }),
          modelClient: createFakeModel([ok()]),
          usage: createUsageRecorder({
            store: createMemoryDocumentStore(),
            pricing,
            now: time.now,
            errorRateAlert: { threshold: 0.2, minRequests: 1 },
          }),
        }),
      ),
      0,
    );
    await chat(server.url);
    for (let i = 0; i < 5; i++) expect((await chat(server.url)).status).toBe(429);

    expect(rateEvents()).toEqual([]);
  });
});

describe("the alert thresholds", () => {
  it("come from the configuration, as production wires them", async () => {
    const config = loadConfig({ ALERT_CHAT_ERROR_RATE: "0", ALERT_CHAT_ERROR_MIN_REQUESTS: "1" });
    const url = await start({
      ...createGuardrails(null, config),
      modelClient: createFakeModel([{ error: new Error("boom") }]),
    });

    await chat(url);

    expect(loggedEvents("chat_error_rate")).toEqual([
      expect.objectContaining({ streamed: 1, errors: 1, threshold: 0 }),
    ]);
  });
});
