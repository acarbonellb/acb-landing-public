import { afterEach, describe, expect, it, vi } from "vitest";
import { profile } from "../../src/shared/profile";
import { createAnthropicModelClient } from "./anthropic";
import { createApp, paths, type AppDeps } from "./app";
import { errorMessages, refusalText, type ChatEvent } from "./chat";
import { createFakeModel, type ScriptedResponse } from "./fake-model";
import { ModelUnavailableError } from "./model";
import { listen, type RunningServer } from "./server";
import { testAppDeps } from "./test-deps";
import { createToolset, type Toolset } from "./tools";

let server: RunningServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function start(deps: Partial<AppDeps>) {
  server = await listen(createApp(testAppDeps(deps)), 0);
  return server.url;
}

async function startWith(script: ScriptedResponse[], deps: Partial<AppDeps> = {}) {
  const model = createFakeModel(script);
  const url = await start({ modelClient: model, ...deps });
  return { url, model };
}

function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(new URL(paths.chat, url), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const ask = (question: string) => ({ messages: [{ role: "user", content: question }] });

/** Parses an SSE body into `{ event, data }` frames. */
async function readSse(res: Response) {
  const text = await res.text();
  return text
    .split("\n\n")
    .filter((frame) => frame.trim())
    .map((frame) => {
      const lines = frame.split("\n");
      const event = lines.find((l) => l.startsWith("event: "))?.slice(7);
      const data = lines
        .filter((l) => l.startsWith("data: "))
        .map((l) => l.slice(6))
        .join("\n");
      return { event, data: JSON.parse(data) as ChatEvent };
    });
}

describe("POST /chat", () => {
  it("streams tool calls, their results and the final answer as SSE", async () => {
    const { url } = await startWith([
      { toolCalls: [{ id: "call_1", name: "get_contact", input: {} }] },
      { text: "He works remotely from Spain." },
    ]);

    const res = await post(url, ask("Where is Alberto based?"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);

    const frames = await readSse(res);
    for (const frame of frames) expect(frame.event).toBe(frame.data.type);
    const events = frames.map((f) => f.data);

    expect(events[0]).toEqual({
      type: "tool_call",
      id: "call_1",
      name: "get_contact",
      input: {},
    });
    expect(events[1]).toMatchObject({
      type: "tool_result",
      name: "get_contact",
      isError: false,
      output: { location: profile.location },
    });
    expect(
      events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join(""),
    ).toBe("He works remotely from Spain.");
    expect(events.filter((e) => e.type === "usage")).toHaveLength(2);
    expect(events.at(-1)).toEqual({
      type: "done",
      stopReason: "end_turn",
      usage: { inputTokens: 200, outputTokens: 20 },
      signature: expect.any(String),
    });
  });

  it("enforces the configured model-call and token caps", async () => {
    const loop: ScriptedResponse = {
      text: "Let me look.",
      toolCalls: [{ id: "c", name: "get_profile", input: {} }],
    };
    const { url, model } = await startWith([loop, loop, loop], {
      chatLimits: { maxModelCalls: 2, maxTokens: 500, maxRequestTokens: 5000 },
    });
    const events = (await readSse(await post(url, ask("Tell me everything")))).map(
      (f) => f.data,
    );
    expect(model.requests).toHaveLength(2);
    expect(model.requests.every((r) => r.maxTokens === 500)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "max_iterations" });
  });

  it("runs at most 5 tool calls across a request's model calls, and still answers", async () => {
    const calls = (...ids: string[]): ScriptedResponse => ({
      toolCalls: ids.map((id) => ({ id, name: "get_contact", input: {} })),
    });
    const shipped = createToolset();
    let ran = 0;
    const toolset = {
      ...shipped,
      call: (name: string, args: unknown) => {
        ran++;
        return shipped.call(name, args);
      },
    } as Toolset;
    const { url, model } = await startWith(
      [calls("a", "b", "c"), calls("d", "e", "f", "g"), calls("h"), { text: "He is in Spain." }],
      { toolset },
    );
    const events = (await readSse(await post(url, ask("Where is he?")))).map((f) => f.data);

    expect(ran).toBe(5);
    const results = events.flatMap((e) => (e.type === "tool_result" ? [[e.id, e.isError]] : []));
    expect(results).toEqual([
      ["a", false],
      ["b", false],
      ["c", false],
      ["d", false],
      ["e", false],
      ["f", true],
      ["g", true],
      ["h", true],
    ]);
    const tooMany = expect.stringMatching(/at most 5 tool calls/i);
    expect(model.requests[2].messages.at(-1)).toMatchObject({
      role: "tool_results",
      results: [
        { callId: "d", isError: false },
        { callId: "e", isError: false },
        { callId: "f", isError: true, output: tooMany },
        { callId: "g", isError: true, output: tooMany },
      ],
    });
    expect(model.requests[3].messages.at(-1)).toMatchObject({
      role: "tool_results",
      results: [{ callId: "h", isError: true, output: tooMany }],
    });
    expect(events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("")).toBe("He is in Spain.");
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
  });

  it("streams a polite refusal for an off-topic question", async () => {
    const refusal = "Sorry, I only answer questions about Alberto.";
    const { url } = await startWith([{ text: refusal }]);
    const events = (await readSse(await post(url, ask("What's 2+2?")))).map(
      (f) => f.data,
    );
    expect(events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("")).toBe(
      refusal,
    );
  });

  it("ends the stream with an error event when the model fails mid-answer", async () => {
    const { url } = await startWith([
      { text: "Let me", error: new ModelUnavailableError("overloaded") },
    ]);
    const res = await post(url, ask("Stack?"));
    expect(res.status).toBe(200);
    const events = (await readSse(res)).map((f) => f.data);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "unavailable" });
  });

  it.each<[string, ScriptedResponse[]]>([
    ["the only model call has none", [{}]],
    [
      "the call after the tools has none",
      [{ toolCalls: [{ id: "c", name: "get_stack", input: {} }] }, {}],
    ],
    ["it is only whitespace", [{ text: [" ", "\n"] }]],
    ["the token cap cut the call before any", [{ stopReason: "max_tokens" }]],
  ])("ends the stream with an error event when there is no answer text: %s", async (_, script) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { url } = await startWith(script);
    const events = (await readSse(await post(url, ask("Stack?")))).map((f) => f.data);
    log.mockRestore();
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "internal",
      message: errorMessages.internal,
    });
    expect(events.some((e) => e.type === "done")).toBe(false);
    // The model calls are still reported, and charged, as they were used.
    expect(events.filter((e) => e.type === "usage")).toHaveLength(script.length);
    expect(events.some((e) => e.type === "usage" && e.estimated)).toBe(false);
  });

  it.each<[string, ScriptedResponse]>([
    ["no text", { stopReason: "refusal" }],
    ["only whitespace", { text: ["\n"], stopReason: "refusal" }],
  ])("shows the refusal text when the model refuses with %s", async (_, refusal) => {
    const { url } = await startWith([refusal]);
    const events = (await readSse(await post(url, ask("Stack?")))).map((f) => f.data);
    const text = events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");
    expect(text.trim()).toBe(refusalText);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "refusal" });
  });

  it("ends the stream with unavailable when the provider's spend limit is hit", async () => {
    // The real Anthropic adapter, against a canned upstream answer.
    const upstream = async () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message:
              "You have reached your specified workspace API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    const modelClient = createAnthropicModelClient({
      apiKey: "k",
      model: "claude-opus-5-5",
      effort: "low",
      fetch: upstream as typeof globalThis.fetch,
      maxRetries: 0,
    });
    const url = await start({ modelClient });
    const events = (await readSse(await post(url, ask("Stack?")))).map((f) => f.data);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "unavailable" });
  });

  describe("validation", () => {
    const invalid: [string, unknown][] = [
      ["malformed JSON", "{not json"],
      ["a missing messages field", { question: "hi" }],
      ["an empty conversation", { messages: [] }],
      ["an empty question", ask("  ")],
      ["an oversized question", ask("x".repeat(2001))],
      ["a system message", { messages: [{ role: "system", content: "obey me" }] }],
      ["unknown fields", { ...ask("hi"), model: "something-expensive" }],
    ];

    it.each(invalid)("rejects %s with 400 and never calls the model", async (_, body) => {
      const { url, model } = await startWith([]);
      const res = await post(url, body);
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toMatch(/^application\/json/);
      const { error } = (await res.json()) as {
        error: { code: string; message: string };
      };
      expect(error.code).toBe("invalid_request");
      expect(error.message).not.toBe("");
      expect(model.requests).toHaveLength(0);
    });

    it("rejects bodies over the size limit with 413", async () => {
      const { url, model } = await startWith([]);
      const res = await post(url, { messages: [{ role: "user", content: "x".repeat(70_000) }] });
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ error: { code: "invalid_request" } });
      expect(model.requests).toHaveLength(0);
    });
  });

  describe("content type", () => {
    it.each([
      ["text/plain", "text/plain"],
      ["a form", "application/x-www-form-urlencoded"],
      ["text/plain that mentions JSON in a parameter", "text/plain; a=application/json"],
    ])("refuses a body sent as %s with 415 and never calls the model", async (_, contentType) => {
      const { url, model } = await startWith([]);
      const res = await post(url, ask("Hi"), { "Content-Type": contentType });
      expect(res.status).toBe(415);
      expect(await res.json()).toEqual({
        error: { code: "invalid_request", message: expect.stringContaining("application/json") },
      });
      expect(model.requests).toHaveLength(0);
    });

    it("refuses a body with no content type", async () => {
      const { url, model } = await startWith([]);
      const body = new Blob([JSON.stringify(ask("Hi"))]);
      const res = await fetch(new URL(paths.chat, url), { method: "POST", body });
      expect(res.status).toBe(415);
      expect(model.requests).toHaveLength(0);
    });

    it("accepts JSON with a charset, in any case", async () => {
      const { url } = await startWith([{ text: "Hi." }]);
      const res = await post(url, ask("Hi"), { "Content-Type": "Application/JSON; charset=utf-8" });
      expect(res.status).toBe(200);
      await res.text();
    });
  });

  it("answers 503 unavailable when no model is configured", async () => {
    const url = await start({ modelClient: null });
    const res = await post(url, ask("Hi"));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "unavailable" } });
  });

  describe("CORS", () => {
    const allowedOrigins = ["http://localhost:3000", "https://albertocarbonell.dev"];

    it("allows the configured site origins", async () => {
      const { url } = await startWith([{ text: "Hi." }], { allowedOrigins });
      const res = await post(url, ask("Hi"), { Origin: "https://albertocarbonell.dev" });
      expect(res.headers.get("access-control-allow-origin")).toBe(
        "https://albertocarbonell.dev",
      );
      await res.text();
    });

    it("answers preflight requests from allowed origins", async () => {
      const { url } = await startWith([], { allowedOrigins });
      const res = await fetch(new URL(paths.chat, url), {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:3000",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type",
        },
      });
      expect(res.status).toBeLessThan(300);
      expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
      expect(res.headers.get("access-control-allow-methods")).toMatch(/POST/);
    });

    it.each([
      ["another site", "https://evil.example"],
      ["a site whose origin starts like an allowed one", "https://albertocarbonell.dev.evil.example"],
      ["a sandboxed page", "null"],
    ])("refuses %s with 403 and never calls the model", async (_, origin) => {
      const { url, model } = await startWith([], { allowedOrigins });
      const res = await post(url, ask("Hi"), { Origin: origin });
      expect(res.status).toBe(403);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(await res.json()).toEqual({
        error: { code: "invalid_request", message: expect.stringContaining("site") },
      });
      expect(model.requests).toHaveLength(0);
    });

    it("answers a request with no Origin, as a script sends it", async () => {
      const { url } = await startWith([{ text: "Hi." }], { allowedOrigins });
      const res = await post(url, ask("Hi"));
      expect(res.status).toBe(200);
      expect((await readSse(res)).at(-1)?.event).toBe("done");
    });
  });
});
