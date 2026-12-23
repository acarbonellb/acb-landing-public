// A check question over `POST /chat`: the chat request of the deploy's check,
// known by its header. It is limited and charged like a visitor's, and left
// out of the usage stats and the error-rate alert.
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkQuestionHeader } from "../../src/shared/chat-contract";
import { createApp, paths, type AppDeps } from "./app";
import { createMemoryDailyQuota } from "./daily-quota";
import { createMemoryDocumentStore } from "./document-store";
import { createFakeModel, type ScriptedResponse } from "./fake-model";
import { createMemoryRateLimiter } from "./rate-limit";
import { createMemorySpendCap } from "./spend-cap";
import { testAppDeps } from "./test-deps";
import { createUsageRecorder, type StatsResponse } from "./usage";

afterEach(() => vi.restoreAllMocks());

// One model call of at most 1,000 output tokens, at $20/MTok output and no
// input price: each chat request's worst case is $0.02, and a full answer
// spends exactly that.
const pricing = { inputUsdPerMTok: 0, outputUsdPerMTok: 20 };
const chatLimits = { maxModelCalls: 1, maxTokens: 1000, maxRequestTokens: 1000 };
const fullAnswer: ScriptedResponse = { text: "Hi.", usage: { inputTokens: 100, outputTokens: 1000 } };
const failure: ScriptedResponse = { error: new Error("boom") };

function start(script: ScriptedResponse[], deps: Partial<AppDeps> = {}) {
  const model = createFakeModel(script);
  // No snapshot, so `/stats` always answers what is recorded so far.
  const usage = createUsageRecorder({ store: createMemoryDocumentStore(), pricing, statsMaxAgeMs: 0 });
  return { app: createApp(testAppDeps({ chatLimits, modelClient: model, usage, ...deps })), model };
}

type App = ReturnType<typeof createApp>;

const ask = async (app: App, headers: Record<string, string>) => {
  const res = await app.request(paths.chat, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ messages: [{ role: "user", content: "Who is Alberto?" }] }),
  });
  // Read to the end, so it's charged.
  return { status: res.status, body: await res.text() };
};
/** A visitor's question, by default from the same address as the check. */
const askAsVisitor = (app: App, ip = "198.51.100.1") => ask(app, { "X-Forwarded-For": ip });
const askAsCheck = (app: App) => ask(app, { "X-Forwarded-For": "198.51.100.1", [checkQuestionHeader]: "1" });

const chatStats = async (app: App) =>
  ((await (await app.request(paths.stats)).json()) as StatsResponse).current.chat;

describe("a check question", () => {
  it("is answered, and isn't in the usage stats", async () => {
    const { app } = start([fullAnswer]);

    expect((await askAsCheck(app)).body).toMatch(/event: done/);
    expect(await chatStats(app)).toEqual(await chatStats(start([]).app));
  });

  it("is charged to the daily quota: its key gets no second full answer", async () => {
    const { app } = start([fullAnswer], { dailyQuota: createMemoryDailyQuota({ quotaUsd: 0.03, pricing }) });
    expect((await askAsCheck(app)).status).toBe(200);

    const refused = await askAsVisitor(app);
    expect(refused.status).toBe(429);
    expect(refused.body).toContain("resetsAt");
  });

  it("is charged to the daily budget: other visitors find it spent", async () => {
    const { app } = start([fullAnswer], {
      spendCap: createMemorySpendCap({ capUsd: 1, dailyBudgetUsd: 0.03, pricing }),
    });
    expect((await askAsCheck(app)).status).toBe(200);
    expect((await askAsVisitor(app, "198.51.100.2")).body).toContain("daily_budget_reached");
  });

  it("is charged to the spend cap: other visitors find it reached", async () => {
    const { app } = start([fullAnswer], {
      spendCap: createMemorySpendCap({ capUsd: 0.03, dailyBudgetUsd: 0.03, pricing }),
    });
    expect((await askAsCheck(app)).status).toBe(200);
    const refused = await askAsVisitor(app, "198.51.100.2");
    expect(refused.status).toBe(503);
    expect(refused.body).toMatch(/"unavailable".*resetsAt/);
  });

  const oneRequest = () => createMemoryRateLimiter({ limit: 1, windowMs: 60_000 });
  it.each<[string, number, () => Partial<AppDeps>]>([
    ["the per-IP rate limit", 429, () => ({ chatRateLimiter: oneRequest() })],
    ["the global ceiling", 429, () => ({ chatGlobalCeiling: oneRequest() })],
    ["the daily quota", 429, () => ({ dailyQuota: createMemoryDailyQuota({ quotaUsd: 0.03, pricing }) })],
    ["the daily budget", 503, () => ({ spendCap: createMemorySpendCap({ capUsd: 1, dailyBudgetUsd: 0.03, pricing }) })],
    ["the spend cap", 503, () => ({ spendCap: createMemorySpendCap({ capUsd: 0.03, dailyBudgetUsd: 0.03, pricing }) })],
  ])("doesn't get past %s a visitor used up, and its refusal isn't counted", async (_, status, limits) => {
    const { app, model } = start([fullAnswer], limits());
    expect((await askAsVisitor(app)).status).toBe(200);
    const before = await chatStats(app);

    expect((await askAsCheck(app)).status).toBe(status);
    expect(model.requests).toHaveLength(1);
    expect(before.requests).toBe(1);
    expect(await chatStats(app)).toEqual(before);
  });

  it("doesn't raise the error-rate alert when it fails, however often", async () => {
    const failures = Array.from({ length: 10 }, () => failure);
    const unlimited = createMemoryRateLimiter({ limit: 1000, windowMs: 60_000 });
    const { app } = start(failures, { chatRateLimiter: unlimited });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const alerts = () => logged.mock.calls.filter(([line]) => String(line).includes('"event":"chat_error_rate"'));

    for (let i = 0; i < 5; i++) expect((await askAsCheck(app)).body).toMatch(/event: error/);
    await chatStats(app); // writes the waiting batch, where the alert is judged
    expect(alerts()).toEqual([]);

    // The same failures from a visitor do.
    for (let i = 0; i < 5; i++) await askAsVisitor(app);
    await chatStats(app);
    expect(alerts()).toHaveLength(1);
  });
});
