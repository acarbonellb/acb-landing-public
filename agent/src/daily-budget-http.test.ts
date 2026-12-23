// The daily budget over `POST /chat`: a tenth of the spend cap for all
// visitors together, per UTC day.
import { describe, expect, it } from "vitest";
import { createApp, httpErrorMessages, paths, type AppDeps } from "./app";
import { createMemoryDailyQuota } from "./daily-quota";
import { createMemoryDocumentStore } from "./document-store";
import { createFakeModel, type ScriptedResponse } from "./fake-model";
import { createStoreSpendCap, spendPath } from "./spend-cap";
import { testAppDeps } from "./test-deps";

const origin = "https://albertocarbonell.dev";

// One model call of at most 1,000 output tokens, at $20/MTok output and no
// input price: each chat request's worst case is $0.02, and a call that uses
// all 1,000 output tokens spends exactly that.
const pricing = { inputUsdPerMTok: 0, outputUsdPerMTok: 20 };
const chatLimits = { maxModelCalls: 1, maxTokens: 1000, maxRequestTokens: 1000 };
const fullAnswer: ScriptedResponse = { text: "Hi.", usage: { inputTokens: 100, outputTokens: 1000 } };

/** A shared store and a clock moved by hand, with instances of the agent on both. */
function service(iso: string, caps: { capUsd: number; dailyBudgetUsd?: number }) {
  const store = createMemoryDocumentStore();
  let now = Date.parse(iso);
  const instance = (script: ScriptedResponse[], deps: Partial<AppDeps> = {}) => {
    const model = createFakeModel(script);
    const spendCap = createStoreSpendCap({ store, ...caps, pricing, now: () => now });
    return { app: createApp(testAppDeps({ chatLimits, modelClient: model, spendCap, ...deps })), model };
  };
  return { store, instance, setTime: (next: string) => (now = Date.parse(next)) };
}

type App = ReturnType<typeof createApp>;

let lastKey = 0;
/** An address no other request used, so only limits over all visitors can refuse it. */
const newKey = () => `198.51.100.${(lastKey = (lastKey + 1) % 256)}`;

const chat = async (app: App, ip = newKey(), init: RequestInit = {}, ctx?: Parameters<App["fetch"]>[2]) =>
  app.fetch(
    new Request(new URL(paths.chat, "http://agent.test"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": ip, Origin: origin },
      body: JSON.stringify({ messages: [{ role: "user", content: "Who is Alberto?" }] }),
      ...init,
    }),
    {},
    ctx,
  );

/** Whether the chat answered (its stream read to the end, so it's charged), or the refusal's code. */
async function outcome(res: Response) {
  const body = await res.text();
  return res.status === 200 ? "answered" : (JSON.parse(body) as { error: { code: string } }).error.code;
}

const ask = async (app: App, ip?: string) => outcome(await chat(app, ip));

/** Starts a chat request whose model call hangs; `leave` ends it and waits for it to settle. */
async function startHanging(app: App) {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
    passThroughOnException: () => {},
    props: {},
  };
  const visitor = new AbortController();
  const body = (await chat(app, newKey(), { signal: visitor.signal }, ctx)).body!.getReader();
  await body.read();
  return {
    async leave() {
      visitor.abort();
      await body.cancel();
      for (let i = 0; i < pending.length; i++) await pending[i];
    },
  };
}
const hanging: ScriptedResponse = { text: "Thinking it over", hang: true };

describe("daily budget", () => {
  it("closes the chat for a new key once several keys together have spent it, without calling the model", async () => {
    // A daily budget of $0.05: two full answers fit, a third doesn't.
    const { app, model } = service("2026-11-15T22:00:00Z", { capUsd: 0.5 }).instance([fullAnswer, fullAnswer]);

    expect(await ask(app, "198.51.100.1")).toBe("answered");
    expect(await ask(app, "198.51.100.2")).toBe("answered");
    const res = await chat(app, "198.51.100.3");

    expect(res.status).toBe(503);
    expect(res.headers.get("access-control-allow-origin")).toBe(origin);
    expect(await res.json()).toEqual({
      error: {
        code: "daily_budget_reached",
        message: httpErrorMessages.dailyBudget,
        resetsAt: "2026-11-16T00:00:00.000Z",
      },
    });
    expect(model.requests).toHaveLength(2);
  });

  it("reopens the chat at midnight UTC, and the month's total keeps what was spent", async () => {
    // Two full answers a day, three a month.
    const { instance, setTime } = service("2026-11-15T23:59:59Z", { capUsd: 0.07, dailyBudgetUsd: 0.05 });
    const { app } = instance([fullAnswer, fullAnswer, fullAnswer]);
    expect(await ask(app)).toBe("answered");
    expect(await ask(app)).toBe("answered");
    expect(await ask(app)).toBe("daily_budget_reached");

    setTime("2026-11-16T00:00:00Z");
    expect(await ask(app)).toBe("answered");
    // $0.02 spent today, but $0.06 this month.
    expect(await ask(app)).toBe("unavailable");
  });

  it("gives way to the spend cap's answer when both are reached", async () => {
    const { app } = service("2026-11-15T22:00:00Z", { capUsd: 0.03, dailyBudgetUsd: 0.03 }).instance([fullAnswer]);
    expect(await ask(app)).toBe("answered");

    expect(await (await chat(app)).json()).toEqual({
      error: {
        code: "unavailable",
        message: httpErrorMessages.spendCap,
        resetsAt: "2026-12-01T00:00:00.000Z",
      },
    });
  });

  it("isn't overshot by concurrent requests on several instances", async () => {
    const { instance } = service("2026-11-15T22:00:00Z", { capUsd: 0.5 });
    const instances = Array.from({ length: 3 }, () => instance([fullAnswer, fullAnswer]).app);

    const outcomes = await Promise.all([...instances, ...instances].map((app) => ask(app)));

    expect(outcomes.filter((o) => o === "answered")).toHaveLength(2);
    expect(outcomes.filter((o) => o === "daily_budget_reached")).toHaveLength(4);
  });

  it("releases the daily quota's reservation when it refuses", async () => {
    // The key's quota has room for one worst case: one left held would refuse the next request.
    const dailyQuota = createMemoryDailyQuota({ quotaUsd: 0.03, pricing });
    const closed = service("2026-11-15T22:00:00Z", { capUsd: 0.1 }).instance([], { dailyQuota });
    for (let i = 0; i < 3; i++) expect(await ask(closed.app, "198.51.100.1")).toBe("daily_budget_reached");

    const open = service("2026-11-15T22:00:00Z", { capUsd: 0.5 }).instance([fullAnswer], { dailyQuota });
    expect(await ask(open.app, "198.51.100.1")).toBe("answered");
  });

  describe("around midnight UTC", () => {
    // Room for one worst case a day.
    const oneADay = { capUsd: 0.5, dailyBudgetUsd: 0.03 };

    it("charges a request to the day it started in, not the day it ended in", async () => {
      const { instance, setTime } = service("2026-11-15T23:59:00Z", oneADay);
      const { app } = instance([hanging, fullAnswer]);
      const visitor = await startHanging(app);

      setTime("2026-11-16T00:01:00Z");
      await visitor.leave();

      expect(await ask(app)).toBe("answered");
      setTime("2026-11-15T23:59:59Z");
      expect(await ask(app)).toBe("daily_budget_reached");
    });

    it("doesn't hold today's budget for a request of yesterday that is still running", async () => {
      const { instance, setTime } = service("2026-11-15T23:59:00Z", oneADay);
      const { app } = instance([hanging, fullAnswer]);
      const visitor = await startHanging(app);

      setTime("2026-11-16T00:01:00Z");
      expect(await ask(app)).toBe("answered");
      await visitor.leave();
    });

    it("charges a hold that expires unsettled to its own day, whichever day finds it", async () => {
      const { instance, setTime } = service("2026-11-15T23:50:00Z", { capUsd: 0.05, dailyBudgetUsd: 0.03 });
      // An instance that dies mid-answer: its request never settles.
      await startHanging(instance([hanging]).app);
      const { app } = instance([fullAnswer]);

      setTime("2026-11-16T00:06:00Z");
      expect(await ask(app)).toBe("answered");
      // The month was charged both: a third $0.02 doesn't fit in its $0.05.
      expect(await ask(app)).toBe("unavailable");
    });

    it("counts a hold that expires on its own day against that day", async () => {
      const { instance, setTime } = service("2026-11-15T10:00:00Z", oneADay);
      await startHanging(instance([hanging]).app);

      setTime("2026-11-15T10:16:00Z");
      expect(await ask(instance([]).app)).toBe("daily_budget_reached");
    });
  });

  describe("on the last day of a month", () => {
    it("says the chat reopens on the 1st, and it does", async () => {
      const { instance, setTime } = service("2026-12-31T20:00:00Z", { capUsd: 0.5, dailyBudgetUsd: 0.03 });
      const { app } = instance([fullAnswer, fullAnswer]);
      expect(await ask(app)).toBe("answered");

      expect(await (await chat(app)).json()).toMatchObject({
        error: { code: "daily_budget_reached", resetsAt: "2027-01-01T00:00:00.000Z" },
      });
      setTime("2027-01-01T00:00:00Z");
      expect(await ask(app)).toBe("answered");
    });

    it("charges a request that ends in the next month to the day and the month it started in", async () => {
      // The month has room for two full answers, so a charge to December would leave room for one.
      const { instance, setTime } = service("2026-11-30T23:59:00Z", { capUsd: 0.05, dailyBudgetUsd: 0.03 });
      const { app } = instance([hanging, fullAnswer, fullAnswer]);
      const visitor = await startHanging(app);

      setTime("2026-12-01T00:01:00Z");
      await visitor.leave();

      setTime("2026-11-30T23:59:30Z");
      expect(await ask(app)).toBe("daily_budget_reached");
      setTime("2026-12-01T00:02:00Z");
      expect(await ask(app)).toBe("answered");
      setTime("2026-12-02T00:00:00Z");
      expect(await ask(app)).toBe("answered");
    });
  });

  it("starts from nothing on a spend document written before there was one", async () => {
    const { store, instance } = service("2026-11-15T10:00:00Z", { capUsd: 0.5 });
    await store.update(spendPath(Date.parse("2026-11-15T10:00:00Z")), () => ({
      doc: {
        spentUsd: 0.3,
        holds: {
          expired: { usd: 0.02, expireAt: new Date("2026-11-15T09:59:00Z") },
          running: { usd: 0.02, expireAt: new Date("2026-11-15T10:10:00Z") },
        },
        alerted: { threshold_50: true },
      },
      result: undefined,
    }));
    const { app } = instance([fullAnswer, fullAnswer]);

    expect(await ask(app)).toBe("answered");
    expect(await ask(app)).toBe("answered");
    expect(await ask(app)).toBe("daily_budget_reached");
  });
});
