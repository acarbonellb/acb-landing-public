// The question check, run against a stub agent: it asks one real question to
// know that the agent reaches the model. The deploy's smoke check runs it on
// the candidate.
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";
import { checkQuestionHeader, type ChatEvent, type HttpErrorBody } from "../src/shared/chat-contract";
import { closeServers, listen, runScript } from "./script-testing";

const script = resolve(__dirname, "agent-question-check.sh");

afterEach(closeServers);

/** What the stub's answers and messages all say, so a test can look for it in the output. */
const secret = "secret-answer";

type Reply = (res: ServerResponse) => void;

const frame = (event: ChatEvent) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/** Streams `events` and ends. */
const stream =
  (...events: ChatEvent[]): Reply =>
  (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map(frame).join(""));
  };

/** Refuses before streaming, with the agent's error body. */
const refuse =
  (status: number, error: Omit<HttpErrorBody["error"], "message">): Reply =>
  (res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { ...error, message: secret } } satisfies HttpErrorBody));
  };

/** Answers `status` with a body that isn't the agent's. */
const plain =
  (status: number, body: string): Reply =>
  (res) => {
    res.writeHead(status, { "content-type": "text/plain" });
    res.end(body);
  };

const usage = { inputTokens: 10, outputTokens: 5 };
const words = (delta: string): ChatEvent => ({ type: "text", delta });
const done: ChatEvent = { type: "done", stopReason: "end_turn", usage, signature: "a.1.b" };
const answered = stream(words("The "), words(`${secret}.`), { type: "usage", iteration: 1, ...usage }, done);

const failed: ChatEvent = { type: "error", code: "unavailable", message: secret };

/** A stub agent that gives `replies` in order, then repeats the last one. */
async function stubAgent(...replies: Reply[]) {
  const requests: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const url = await listen(async (req, res) => {
    const { method, url, headers } = req;
    const reply = replies[Math.min(requests.length, replies.length - 1)];
    requests.push({ method, url, headers, body: await text(req) });
    reply(res);
  });
  return { url, requests };
}

const check = (url: string) => runScript(script, [url], { QUESTION_TIMEOUT: "1" });

describe("the question check", () => {
  it("passes on an answer, asked once with the check's header, and doesn't print it", async () => {
    const agent = await stubAgent(answered);
    const { code, output } = await check(agent.url);

    expect(output).not.toContain(secret);
    expect(code).toBe(0);
    expect(agent.requests).toHaveLength(1);
    expect(agent.requests[0]).toMatchObject({ method: "POST", url: "/chat" });
    expect(agent.requests[0].headers).toHaveProperty(checkQuestionHeader.toLowerCase());
    expect(JSON.parse(agent.requests[0].body)).toEqual({
      messages: [{ role: "user", content: expect.stringContaining("Alberto") }],
    });
  });

  it.each<[string, Reply, string]>([
    ["an error event", stream(failed), "error event (unavailable)"],
    ["an error event after some text", stream(words(secret), failed), "error event (unavailable)"],
    ["an error event of a bug or a refused call", stream({ ...failed, code: "internal" }), "error event (internal)"],
    ["an error event with a code it doesn't know", stream({ ...failed, code: secret as "internal" }), "error event"],
    ["no text at all", stream(done), "empty answer"],
    ["an answer of spaces only", stream(words(" \n"), done), "empty answer"],
    ["a stream that ends without its last event", stream(words(secret)), "without a done event"],
    ["a stream it can't read", plain(200, `data: {"type":"done", ${secret}\n\n`), "couldn't read"],
    ["an empty body", plain(200, ""), "without a done event"],
    ["a 503 with no reopening time", refuse(503, { code: "unavailable" }), "503 with no reopening time"],
    ["a 503 that isn't the agent's", plain(503, secret), "503 with no reopening time"],
    ["a 429 that isn't the agent's", plain(429, secret), "429 that isn't the agent's"],
    ["a 429 in JSON that isn't the agent's", plain(429, `{"error":{"code":429,"message":"${secret}"}}`), "429 that isn't"],
    ["any other status", refuse(400, { code: "invalid_request" }), "answered 400"],
    ["a dropped connection", (res) => void res.socket?.destroy(), "couldn't reach"],
  ])("fails on %s after three tries, printing nothing of the body", async (_, reply, reason) => {
    const agent = await stubAgent(reply);
    const { code, output } = await check(agent.url);

    expect(output).not.toContain(secret);
    expect(output).toContain(reason);
    expect(output).toContain("::error::");
    expect(code).toBe(1);
    expect(agent.requests).toHaveLength(3);
  });

  it("fails when the stream hangs, each try ended by the time limit", async () => {
    const agent = await stubAgent((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(frame(words(secret)));
    });
    const started = performance.now();
    const { code, output } = await check(agent.url);

    expect(performance.now() - started).toBeLessThan(4500);
    expect(output).not.toContain(secret);
    expect(output).toContain("didn't end");
    expect(code).toBe(1);
    expect(agent.requests).toHaveLength(3);
  });

  it("passes when a later try is answered, with no error", async () => {
    const agent = await stubAgent(stream(failed), refuse(503, { code: "unavailable" }), answered);
    const { code, output } = await check(agent.url);

    expect(output).not.toMatch(/::error::|::warning::/);
    expect(code).toBe(0);
    expect(agent.requests).toHaveLength(3);
  });

  const resetsAt = "2026-11-16T00:00:00.000Z";
  const rateLimited = refuse(429, { code: "rate_limited", retryAfterSeconds: 30 });
  it.each<[string, Reply[]]>([
    ["a rate limit", [stream(failed), rateLimited]],
    ["the chat closed for today", [stream(failed), refuse(503, { code: "daily_budget_reached", resetsAt })]],
    ["a rate limit at the third try", [stream(failed), stream(failed), rateLimited]],
  ])("fails when %s comes after a failed try: the limit doesn't hide the failure", async (_, replies) => {
    const agent = await stubAgent(...replies);
    const { code, output } = await check(agent.url);

    expect(output).not.toContain(secret);
    expect(output).not.toContain("::warning::");
    expect(output).toContain("::error::");
    expect(code).toBe(1);
    expect(agent.requests).toHaveLength(3);
  });

  it("passes on an answer after a failed try and a limit", async () => {
    const agent = await stubAgent(stream(failed), rateLimited, answered);
    expect((await check(agent.url)).code).toBe(0);
  });

  it.each<[string, Reply, string]>([
    ["a rate limit", rateLimited, "rate limited"],
    ["closed for today", refuse(503, { code: "daily_budget_reached", resetsAt }), "closed for today"],
    ["the spend cap reached", refuse(503, { code: "unavailable", resetsAt }), "spend cap reached"],
  ])("passes with a warning on %s, asking once and printing nothing of the body", async (_, reply, reason) => {
    const agent = await stubAgent(reply);
    const { code, output } = await check(agent.url);

    expect(output).not.toContain(secret);
    expect(output).toMatch(new RegExp(`::warning::.*${reason}`));
    expect(output).not.toContain("::error::");
    expect(code).toBe(0);
    expect(agent.requests).toHaveLength(1);
  });
});
