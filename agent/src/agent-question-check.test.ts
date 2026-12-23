// The deploy's question check (scripts/agent-question-check.sh), run against
// the real app with the fake model, so the script and the chat contract agree.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, paths, type AppDeps } from "./app";
import { createFakeModel, type ScriptedResponse } from "./fake-model";
import { ModelUnavailableError } from "./model";
import { listen, type RunningServer } from "./server";
import { createMemorySpendCap } from "./spend-cap";
import { testAppDeps } from "./test-deps";
import type { StatsResponse } from "./usage";

const script = fileURLToPath(new URL("../../scripts/agent-question-check.sh", import.meta.url));

let server: RunningServer | undefined;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = undefined;
});

/** Runs the check on an agent with `responses` scripted: its exit code, its output and what the agent then counts. */
async function check(responses: ScriptedResponse[], deps: Partial<AppDeps> = {}) {
  const model = createFakeModel(responses);
  server = await listen(createApp(testAppDeps({ modelClient: model, ...deps })), 0, "127.0.0.1");
  const { code, stdout } = await promisify(execFile)("bash", [script, server.url], {
    env: { ...process.env, SMOKE_RETRY_DELAY: "0" },
  }).then(
    (done) => ({ code: 0, ...done }),
    (error: { code: number; stdout: string }) => error,
  );
  const stats = (await (await fetch(new URL(paths.stats, server.url))).json()) as StatsResponse;
  return { code, output: stdout, calls: model.requests.length, counted: stats.current.chat.requests };
}

describe("the question check on the agent", () => {
  it("passes on an answer that used a tool", async () => {
    const answered = await check([
      { toolCalls: [{ id: "t1", name: "get_stack", input: {} }], stopReason: "tool_use" },
      { text: "TypeScript, among others." },
    ]);
    expect(answered).toEqual({ code: 0, output: "  the agent answered\n", calls: 2, counted: 0 });
  });

  it.each([
    ["the provider refuses the call, as for a wrong key", new Error("401 invalid x-api-key"), "internal"],
    ["the model is overloaded", new ModelUnavailableError("Claude is unavailable"), "unavailable"],
  ])("fails when %s", async (_, error, event) => {
    const { code, output, calls, counted } = await check([{ error }, { error }, { error }]);
    expect(output).toContain(`error event (${event})`);
    expect({ code, calls, counted }).toEqual({ code: 1, calls: 3, counted: 0 });
  });

  it.each([
    ["the daily budget", { capUsd: 1, dailyBudgetUsd: 0 }, "closed for today"],
    ["the spend cap", { capUsd: 0 }, "spend cap reached"],
  ])("passes with a warning once %s closed the chat", async (_, caps, reason) => {
    const pricing = { inputUsdPerMTok: 1, outputUsdPerMTok: 5 };
    const spendCap = createMemorySpendCap({ ...caps, pricing });
    const { code, output, calls } = await check([], { spendCap });
    expect(output).toContain(reason);
    expect({ code, calls }).toEqual({ code: 0, calls: 0 });
  });

  it("fails when no model is configured", async () => {
    const { code, output } = await check([], { modelClient: null });
    expect(output).toContain("503 with no reopening time");
    expect(code).toBe(1);
  });
});
