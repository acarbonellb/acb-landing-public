// The agent smoke check, run against a stub agent and a stub Firestore. Two
// checks run on the candidate only (`--agent-only`), never on the live URL
// after traffic moves: the deep health check, because flooding the live
// `/health?deep=1` must not 429 it and roll the deploy back, and the anonymous
// Firestore read, which says nothing about a revision.
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const script = resolve(__dirname, "agent-smoke-check.sh");
const run = promisify(execFile);

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function listen(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const mcpTools = ["get_profile", "get_experience", "get_projects", "get_stack", "get_contact"];

/** What a healthy agent answers to each request of the smoke check: a status and a body. */
async function healthyAnswer(req: IncomingMessage): Promise<[number, unknown]> {
  const body = await text(req);
  if (req.url?.startsWith("/health")) return [200, { status: "ok" }];
  if (req.url === "/stats") return [200, { current: { week: "2026-W45" }, previous: { week: "2026-W44" } }];
  if (req.url === "/mcp" && body.includes("tools/list")) {
    return [200, { result: { tools: mcpTools.map((name) => ({ name })) } }];
  }
  if (req.url === "/mcp") {
    // Built here, as the repo tree holds no address.
    return [200, { result: { structuredContent: { email: ["someone", "agent.test"].join("@") } } }];
  }
  if (req.method === "OPTIONS") return [204, undefined];
  return [400, { error: "every earlier answer needs its signature" }];
}

/** A stub agent that passes every check, and the path and query of each request it got. */
async function stubAgent() {
  const requested: string[] = [];
  const url = await listen(async (req, res) => {
    requested.push(req.url ?? "");
    const [status, body] = await healthyAnswer(req);
    const origin = req.url === "/stats" ? "*" : (req.headers.origin ?? "");
    res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": origin });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  });
  return { url, requested };
}

const refused = { status: 403, body: { error: { code: 403, status: "PERMISSION_DENIED" } } };
const unavailable = { status: 503, body: { error: { code: 503, status: "UNAVAILABLE" } } };

/** A stub Firestore that gives `answers` in order, then repeats the last one. */
async function stubFirestore(...answers: { status: number; body: unknown }[]) {
  const requests: IncomingMessage[] = [];
  const url = await listen((req, res) => {
    const { status, body } = answers[Math.min(requests.length, answers.length - 1)];
    requests.push(req);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  return { url, requests };
}

/** Runs the smoke check with no wait between tries; its exit code and everything it printed. */
async function smokeCheck(args: string[], firestoreUrl = "http://127.0.0.1:1") {
  const env = { ...process.env, SMOKE_RETRY_DELAY: "0", FIRESTORE_URL: firestoreUrl };
  const { code, stdout, stderr } = await run("bash", [script, ...args], { env }).then(
    (done) => ({ code: 0, ...done }),
    (error: { code: number; stdout: string; stderr: string }) => error,
  );
  return { code, output: stdout + stderr };
}

describe("agent smoke check", () => {
  it("calls the deep health check on the candidate (--agent-only)", async () => {
    const agent = await stubAgent();
    const firestore = await stubFirestore(refused);
    await smokeCheck(["--agent-only", agent.url, agent.url, "a-project"], firestore.url);
    expect(agent.requested).toContain("/health?deep=1");
  });

  it("doesn't call the deep health check on the live URL", async () => {
    const agent = await stubAgent();
    const { code } = await smokeCheck([agent.url, agent.url]);
    expect(code).toBe(0);
    expect(agent.requested).toContain("/health");
    expect(agent.requested.filter((path) => path.includes("deep"))).toEqual([]);
  });
});

describe("the anonymous Firestore read", () => {
  /** Runs the candidate's check on a healthy agent, so only Firestore decides the result. */
  async function checkCandidate(firestoreUrl: string) {
    const agent = await stubAgent();
    return smokeCheck(["--agent-only", agent.url, agent.url, "a-project"], firestoreUrl);
  }

  it("passes when the read is refused", async () => {
    const firestore = await stubFirestore(refused);
    const { code, output } = await checkCandidate(firestore.url);
    expect(output).toContain("ok    check_firestore_closed");
    expect(code).toBe(0);
    expect(firestore.requests).toHaveLength(1);
    expect(firestore.requests[0].method).toBe("GET");
    expect(firestore.requests[0].url).toMatch(/^\/v1\/projects\/a-project\/databases\/\(default\)\/documents\//);
    expect(firestore.requests[0].headers.authorization).toBeUndefined();
  });

  it("fails when the read is allowed, without printing the document", async () => {
    const document = { name: "documents/usage/secret-id", fields: { note: { stringValue: "secret-value" } } };
    const firestore = await stubFirestore({ status: 200, body: { documents: [document] } });
    const { code, output } = await checkCandidate(firestore.url);
    expect(code).toBe(1);
    expect(output).toContain("FAIL  check_firestore_closed");
    expect(output).toContain("Firestore allowed an anonymous read");
    expect(output).not.toContain("secret");
  });

  it("tries again when Firestore can't be reached", async () => {
    const firestore = await stubFirestore(unavailable, unavailable, refused);
    const { code, output } = await checkCandidate(firestore.url);
    expect(output).toContain("ok    check_firestore_closed");
    expect(code).toBe(0);
    expect(firestore.requests).toHaveLength(3);
  });

  it.each([
    ["answers 503", async () => (await stubFirestore(unavailable)).url],
    ["drops the connection", () => listen((req) => req.socket.destroy())],
  ])("fails as unreachable, not as open, when Firestore %s every time", async (_, firestoreUrl) => {
    const { code, output } = await checkCandidate(await firestoreUrl());
    expect(code).toBe(1);
    expect(output).toContain("FAIL  check_firestore_closed");
    expect(output).toContain("couldn't reach Firestore");
    expect(output).not.toContain("allowed");
  });

  it("fails on any other answer, such as a database that doesn't exist, without calling it open", async () => {
    const firestore = await stubFirestore({ status: 404, body: { error: { code: 404, status: "NOT_FOUND" } } });
    const { code, output } = await checkCandidate(firestore.url);
    expect(code).toBe(1);
    expect(output).toContain("answered 404 to an anonymous read, expected 403");
    expect(output).not.toContain("allowed");
  });

  it("isn't made on the live URL", async () => {
    const agent = await stubAgent();
    const firestore = await stubFirestore(refused);
    await smokeCheck([agent.url, agent.url], firestore.url);
    expect(firestore.requests).toEqual([]);
  });

  it("can't be skipped by leaving the project out", async () => {
    const agent = await stubAgent();
    const { code, output } = await smokeCheck(["--agent-only", agent.url, agent.url]);
    expect(code).not.toBe(0);
    expect(output).toContain("<gcp-project>");
    expect(agent.requested).toEqual([]);
  });
});
