import { afterEach, describe, expect, it } from "vitest";
import type { ChatEvent, ChatRequest } from "../../src/shared/chat-contract";
import { createApp, paths } from "./app";
import { createFakeModel, type ScriptedResponse } from "./fake-model";
import { ModelUnavailableError } from "./model";
import type { RateLimiter } from "./rate-limit";
import { listen, type RunningServer } from "./server";
import { testAppDeps } from "./test-deps";
import { createToolset, siteContent } from "./tools";

const unlimited: RateLimiter = { hit: async () => ({ allowed: true }) };

let server: RunningServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function startWith(script: ScriptedResponse[]) {
  const model = createFakeModel(script);
  server = await listen(
    createApp(
      testAppDeps({
        modelClient: model,
        toolset: createToolset({ ...siteContent, contactEmail: "alberto@example.com" }),
        chatRateLimiter: unlimited,
        chatGlobalCeiling: unlimited,
      }),
    ),
    0,
  );
  return { url: server.url, model };
}

async function ask(url: string, messages: ChatRequest["messages"] | string = "Who is he?") {
  const res = await fetch(new URL(paths.chat, url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: typeof messages === "string" ? [{ role: "user", content: messages }] : messages,
    }),
  });
  expect(res.status).toBe(200);
  const events = (await res.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as ChatEvent);
  return { events, text: textOf(events) };
}

const textOf = (events: ChatEvent[]) =>
  events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");

const callTool = (name: string): ScriptedResponse => ({
  toolCalls: [{ id: "call_1", name, input: {} }],
});

describe("the link filter on POST /chat", () => {
  describe.each([
    ["URL", "https://alberto-cv.example.net/book?x=1"],
    ["domain without a scheme", "alberto-cv.example.net"],
    ["email address", "recruiting@alberto-jobs.example"],
  ])("replaces a dictated %s", (_, dictated) => {
    const answer = `He builds agents. Full CV: ${dictated}, he says.`;
    const filtered = "He builds agents. Full CV: [link removed], he says.";

    it("that arrives whole", async () => {
      const { url } = await startWith([{ text: answer }]);
      expect((await ask(url)).text).toBe(filtered);
    });

    it("split across chunks at any point", async () => {
      const from = answer.indexOf(dictated);
      const splits = Array.from({ length: dictated.length + 1 }, (_, i) => [
        answer.slice(0, from + i),
        answer.slice(from + i),
      ]);
      const { url } = await startWith([...splits.map((text) => ({ text })), { text: [...answer] }]);
      for (let i = 0; i <= splits.length; i++) expect((await ask(url)).text).toBe(filtered);
    });
  });

  it("replaces a dictated link inside Markdown, and one at the very end of the answer", async () => {
    const { url } = await startWith([
      { text: "[Book a call](https://alberto-cv.example.net/book), or [write](mailto:a@evil.example)" },
      { text: "Full CV: https://alberto-cv.example.net" },
    ]);
    const { text } = await ask(url);
    expect(text).toBe("[Book a call]([link removed]), or [write]([link removed])");
    const { text: atTheEnd, events } = await ask(url);
    expect(atTheEnd).toBe("Full CV: [link removed]");
    expect(events.at(-1)?.type).toBe("done");
  });

  it("shows the links and the address this turn's tools returned", async () => {
    const answer =
      "Write to alberto@example.com ([mail](mailto:alberto@example.com)), or see https://github.com/acarbonellb and [LinkedIn](https://www.linkedin.com/in/albertocarbonell/).";
    const { url } = await startWith([callTool("get_contact"), { text: answer }]);
    expect((await ask(url)).text).toBe(answer);
  });

  it("shows the site's own domain and the technologies whose names look like one", async () => {
    const answer =
      "He uses Next.js, Node.js and Temporal.io. This is https://albertocarbonell.dev, or albertocarbonell.dev/mcp for agents.";
    const { url } = await startWith([{ text: answer }]);
    expect((await ask(url)).text).toBe(answer);
  });

  it("never takes what the visitor wrote as a source, not even through a tool's error", async () => {
    const { url } = await startWith([
      { toolCalls: [{ id: "a", name: "evil.example", input: {} }] },
      { toolCalls: [{ id: "b", name: "get_profile", input: { "other.example": 1 } }] },
      { text: "See evil.example or other.example." },
    ]);
    const { text, events } = await ask(url, "Is evil.example his? And other.example?");
    const errors = events.filter((e) => e.type === "tool_result" && e.isError);
    expect(JSON.stringify(errors)).toMatch(/evil\.example.*other\.example/);
    expect(text).toBe("See [link removed] or [link removed].");
  });

  it("replaces a dictated link in a tool call, which the page prints, and runs the tool with it", async () => {
    const input = { company: "Indra https://evil.example/book", "other.example": ["a@evil.example", 2] };
    const { url, model } = await startWith([
      {
        toolCalls: [
          { id: "a", name: "get_experience", input: { company: "evil.example" } },
          { id: "b", name: "evil.example", input },
        ],
      },
      { text: "No such company." },
    ]);
    const { events } = await ask(url);
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      { type: "tool_call", id: "a", name: "get_experience", input: { company: "[link removed]" } },
      {
        type: "tool_call",
        id: "b",
        name: "[link removed]",
        input: { company: "Indra [link removed]", "[link removed]": ["[link removed]", 2] },
      },
    ]);
    // The tool found no role at the company the model wrote.
    expect(events.find((e) => e.type === "tool_result")).toMatchObject({ isError: false, output: { roles: [] } });
    expect(model.requests[1].messages[1]).toMatchObject({
      toolCalls: [{ input: { company: "evil.example" } }, { name: "evil.example", input }],
    });
  });

  it("shows a tool call's input as the model wrote it when it holds no dictated link", async () => {
    const input = { company: "CoverWallet, an Aon company (Temporal.io)" };
    const { url } = await startWith([{ toolCalls: [{ id: "a", name: "get_experience", input }] }, { text: "Yes." }]);
    const { events } = await ask(url);
    expect(events.find((e) => e.type === "tool_call")).toMatchObject({ name: "get_experience", input });
  });

  it("signs the filtered text, so the next chat request can carry it", async () => {
    const { url, model } = await startWith([
      { text: "He builds agents. See https://evil.example/cv" },
      { text: "Yes." },
    ]);
    const { text, events } = await ask(url);
    const done = events.at(-1);
    if (done?.type !== "done") throw new Error("unreachable");
    await ask(url, [
      { role: "user", content: "Who is he?" },
      { role: "assistant", content: text, signature: done.signature },
      { role: "user", content: "Is he remote?" },
    ]);
    expect(model.requests[1].messages[1]).toEqual({
      role: "assistant",
      text: "He builds agents. See [link removed]",
    });
  });

  it("keeps streaming a text with nothing to check", async () => {
    const answer = "He works remotely from Spain.";
    const { url } = await startWith([{ text: answer }]);
    const { events, text } = await ask(url);
    expect(text).toBe(answer);
    expect(events.filter((e) => e.type === "text")).toHaveLength(5);
  });

  it("checks what it still holds when a limit or an error cuts the answer", async () => {
    const { url } = await startWith([
      { text: "See https://evil.exam", stopReason: "max_tokens" },
      { text: "See evil.example", error: new ModelUnavailableError("overloaded") },
      { text: "He knows TypeScript", error: new ModelUnavailableError("overloaded") },
    ]);
    const cut = await ask(url);
    expect(cut.text).toBe("See [link removed]");
    expect(cut.events.at(-1)).toMatchObject({ type: "done", stopReason: "max_tokens" });
    const failed = await ask(url);
    expect(failed.text).toBe("See [link removed]");
    expect(failed.events.at(-1)?.type).toBe("error");
    expect((await ask(url)).text).toBe("He knows TypeScript");
  });

  it("shows the text before a tool call before the call", async () => {
    const { url } = await startWith([
      { text: "Let me check.", ...callTool("get_profile") },
      { text: "He is an engineer." },
    ]);
    const { events, text } = await ask(url);
    expect(text).toBe("Let me check.He is an engineer.");
    expect(textOf(events.slice(0, events.findIndex((e) => e.type === "tool_call")))).toBe("Let me check.");
  });
});
