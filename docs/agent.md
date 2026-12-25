# Agent service

`agent/` is a separate TypeScript service (pnpm workspace package) that answers questions about me. One set of read-only tools (`get_profile`, `get_experience`, `get_projects`, `get_stack`, `get_contact`) reads the same `src/shared/profile.ts` as the landing, bundled in at build time, so the agent and the page never disagree.

The tools are served twice, built on [Hono](https://hono.dev):

- as an **MCP server over Streamable HTTP** (stateless, public, read-only), with the official `@modelcontextprotocol/sdk`;
- to a **chat endpoint** that runs a Claude tool-use loop (official `@anthropic-ai/sdk`) and streams the answer and the tool calls to the browser ([chat contract](chat-contract.md)).

## Commands

```bash
pnpm agent:dev     # http://localhost:8080 (set PORT to change it), reloads on change
pnpm agent:test    # Vitest: tools, chat loop, Anthropic adapter and HTTP tests (fake model, never the real API)
pnpm agent:lint    # tsc + ESLint
pnpm agent:build   # self-contained bundle in agent/dist/main.js; run with `node agent/dist/main.js`
```

## Endpoints

| Path | What |
| --- | --- |
| `POST /mcp` | MCP endpoint (Streamable HTTP). It offers no stream and no session, so any other method but the `OPTIONS` of a CORS preflight gets `405` with `Allow: POST`, before the rate limit |
| `POST /chat` | Chat with the agent, streamed as Server-Sent Events ([chat contract](chat-contract.md)) |
| `GET /health` | Liveness, returns `{"status":"ok"}`; `?deep=1` also reads the store and checks the production config, rate-limited ([health check](chat-contract.md#health-check)) |
| `GET /stats` | This and last week's usage aggregates, public JSON ([usage stats](usage-stats.md)) |

CORS on `/chat` only allows `ALLOWED_ORIGINS`, and a request from any other `Origin` gets `403` ([chat contract](chat-contract.md#errors-before-streaming)); `/mcp` allows any origin, and so does `/stats`.

## The link filter

A visitor can ask the model to end its answer with a line that holds a link, and models often do. The agent (`agent/src/link-filter.ts`, on the chat's event stream) replaces a link, a domain or an email address with `[link removed]` unless it comes from one of these sources ([ADR 0005](adr/0005-link-filter.md)):

- the content module, `src/shared/profile.ts`;
- a result of a tool called in this turn, errors excluded, as an error quotes what the model asked for;
- the site's own domain, any page of it. An address at that domain still has to come from a tool.

| Checked | Passes when |
| --- | --- |
| `http` and `https` URLs, a Markdown link's target included | The whole URL is known, or it is a folder above a known one (the repo's address, when a file in it is linked). A known host with another path, query, port or user name doesn't pass |
| Domains without a scheme, with their path | The same. Capitals and `www.` don't matter. Technologies joined by a slash pass too ("Temporal.io/NestJS") when each one is in the content, spelled as there |
| Email addresses, `mailto:` included | The address is known |

A word is held back until it is complete, because any word can be the start of a domain, and the text before it goes out. What is held when a model call's text ends is checked and sent then, also when a limit or an error cut it. The answer is signed after the filter, so the signature covers what the visitor saw.

A Markdown link counts as part of its word and is held back until its end, as its brackets only show if nothing in it is removed. That lasts until the end of the line or 120 characters past the link's first space (`maxWait` in `agent/src/filtered-text.ts`), whichever comes first. From there on the bracket is ordinary text, so `[0, 10)` or `` `arr[` `` can't stall the answer, and the filter still checks every word after it.

A word is checked as the page prints it: emphasis, code marks and a link's brackets and target are left out, so `evil.[com](x)` is one domain, and the target is checked on its own. The characters browsers read as a dot, such as the Chinese and Japanese full stop, count as one.

A removal leaves no Markdown syntax of its own behind:

| The model writes | The visitor gets |
| --- | --- |
| `[Book a call](https://evil.com)` | `Book a call [link removed]` |
| `[Book a call](https://evil.com "Book")` or `[Book a call]( https://evil.com )` | The same, though the page makes no link of these two forms when nothing in them is removed: it prints them as text, and links only the bare URL inside the second |
| `[evil.com](https://evil.com)` | `[link removed]` |
| `[See evil.com](https://github.com/acarbonellb)` | `See [link removed]`, as the page can't show a link whose label holds the marker |
| `**evil.com**` | `[link removed]` |
| `**evil.com is his**` | `**[link removed] is his**`, as the emphasis also holds text that stays |

If a removed part holds one marker of an emphasis pair, as in `evil.**com is his**`, the text after it waits for the other marker, for at most 120 characters or until the end of the line. Without its pair, the marker in the removed part is dropped and a later one stays as text. The filtered text holds nothing the filter would remove if it ran again: where dropped syntax would join two pieces into a new link, a space goes between them.

The name and the input of a tool call go through the filter too, because the page prints them. The tool runs with the input the model wrote.

What it doesn't do, on purpose:

- It doesn't catch an address spelled out in words ("evil dot com") or with another sign in place of the dot, a phone number, an IP address with no `http://`, or a dictated sentence.
- It doesn't join the text before a tool call with the text after it. A domain the model splits around the call passes, and the page shows it as two pieces with the call between them.
- A Chinese or Japanese full stop also ends a sentence with no space after it, so it only counts as a dot before two lower-case letters. "evil。COM" passes.
- It doesn't change a failed `tool_result`, whose error quotes the input. The page doesn't show it.
- It may remove a technology or file name that reads as a domain and isn't in the content, such as "ASP.NET" or "report.md", and two sentences joined with no space after the full stop ("profile.The"). A known domain with an emoji or an arrow right before it is removed, as they can be part of a name. Names ending in ".js" pass, as no such domain exists.
- It removes the contact address from an answer that repeats it from an earlier turn without calling `get_contact` again.

## Contact through the agent

The page holds no email address, and the contact address is in no file of the repo tree: the agent reads it from `CONTACT_EMAIL`. `pnpm test` fails on any address in a repo file outside reserved test domains (`example.com`, `.test`, ...) and listed third parties; run it with `CONTACT_EMAIL` set in your shell to also search for the real address's scrambled forms (CI runs the tests without it).

The contact section's "ask my agent" button scrolls to the chat and sends a canned question (`contactQuestion` in `src/shared/site-copy.ts`); the agent answers through `get_contact`, and the chat links an address to `mailto:` only when a `get_contact` result in the same answer returned it; any other address, bare or in a `mailto:` link, renders as text. A Markdown link or a bare `https://` URL only renders as a link when it points to the site or a host the tools' content links to (`src/lib/link-hosts.ts`, derived from `src/shared/profile.ts`); any other URL renders as text. The [link filter](#the-link-filter) has already removed the ones a visitor dictated.

If `/chat` answers 503 (closed for today included) or 429, or the stream ends in an error, the page calls `POST /mcp` `tools/call get_contact` on the agent's own URL instead (no model, no spend; open to any origin, under the MCP rate limit) and says so in the chat. If that fails too, or without JavaScript, it shows a LinkedIn link.

## Configuration

Environment variables (none are required to run the MCP server; nothing secret is committed). The schema that reads them is `agent/src/config.ts`; how production sets them is in [Deploy](deploy.md#agent-deploy).

| Variable | Default | What |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | unset | Claude API key. Unset: `POST /chat` answers `503 unavailable`. |
| `ANSWER_SIGNING_KEY` | unset | Key that signs the chat's answers (see [Signed answers](chat-contract.md#signed-answers)), at least 32 characters; Secret Manager in production. Required with `NODE_ENV=production`, where the agent refuses to start without it. Unset elsewhere: each process makes its own, so a restart refuses the answers it signed before. |
| `CONTACT_EMAIL` | unset | The address `get_contact` gives out. It's in no repo file (Secret Manager in production). Unset: `get_contact` returns LinkedIn and GitHub only and says there's no email, so the agent points to LinkedIn. |
| `AGENT_MODEL` | `claude-haiku-5-5` | Claude model for the chat (Haiku 5.5: the cheapest current model) |
| `AGENT_EFFORT` | `low` | `low` / `medium` / `high` / `xhigh` / `max` |
| `AGENT_MAX_TOKENS` | `4096` | Output-token cap per model call |
| `AGENT_MAX_REQUEST_TOKENS` | `8192` | Output-token budget for a whole chat request, shared by all its model calls (each gets the smaller of `AGENT_MAX_TOKENS` and what's left) |
| `AGENT_MAX_ITERATIONS` | `5` | Max model calls per chat request (each one after the first reads tool results) |
| `ALLOWED_ORIGINS` | `http://localhost:3000,https://albertocarbonell.dev` | Comma-separated browser origins allowed to call `/chat` (CORS, and `403` for any other `Origin`) |
| `RATE_LIMIT_CHAT_PER_MINUTE` | `5` | Requests per client IP per minute to `/chat`, invalid ones included |
| `RATE_LIMIT_MCP_PER_MINUTE` | `60` | Requests per client IP per minute to `/mcp` |
| `RATE_LIMIT_STATS_PER_MINUTE` | `30` | Requests per client IP per minute to `/stats` (the page reads it once per load) |
| `RATE_LIMIT_CHAT_GLOBAL_PER_MINUTE` | `10` | Valid requests per minute to `/chat` from all clients together (the global ceiling, counted after validation and before the daily quota; sized by [store cost](guardrails.md#store-cost)) |
| `RATE_LIMIT_MCP_GLOBAL_PER_MINUTE` | `600` | Requests per minute to `/mcp` from all clients together |
| `RATE_LIMIT_STATS_GLOBAL_PER_MINUTE` | `300` | Requests per minute to `/stats` from all clients together. Its store cost is bounded by its 10 s snapshot, not by this ceiling (see [store cost](guardrails.md#store-cost)) |
| `MONTHLY_SPEND_CAP_USD` | `4` | Estimated model spend per UTC month before the chat closes (`0` turns it off). A tenth of it is the [daily budget](guardrails.md#daily-budget), after which the chat closes until midnight UTC. Keep it under the provider's spend limit (see [Guardrails](guardrails.md#provider-spend-limit)) |
| `ALERT_CHAT_ERROR_RATE` | `0.2` | The `chat_error_rate` alert event fires when more than this share (0 to 1) of the last hour's streamed chat requests ended in an error (see [Logs and alerts](logs-and-alerts.md#alert-events)) |
| `ALERT_CHAT_ERROR_MIN_REQUESTS` | `5` | Streamed chat requests the last hour needs before its error rate fires or clears the alert |
| `DAILY_SPEND_QUOTA_USD` | `0.1` | Estimated model spend per rate-limit key per UTC day before that key's chat requests are refused with `429` until midnight UTC (`0` refuses them all). See [Guardrails](guardrails.md#daily-quota) |
| `AGENT_PRICE_INPUT_USD_PER_MTOK` | `AGENT_MODEL`'s list price | Input price used to estimate spend. Unset, it comes from `listPrices` in `agent/src/pricing.ts` (Claude Haiku 5.5: `0.1`, prompts up to 100K tokens); required for a model missing there, or the agent won't start. Cache writes are charged at 1.25x the input price and cache reads at the model's cache-hit price |
| `AGENT_PRICE_OUTPUT_USD_PER_MTOK` | `AGENT_MODEL`'s list price | Output price used to estimate spend (Claude Haiku 5.5: `0.5`); same rules as the input price |
| `AGENT_STORE` | `memory` | Where the durable state (spend cap, daily budget, daily quota, usage stats) is kept; the rate limits are always in memory: `memory` (this process only, lost on restart) or `firestore` (shared, durable; see [Shared store](guardrails.md#shared-store)). With `NODE_ENV=production` (set in `agent/Dockerfile`), `memory` refuses to start unless `AGENT_ALLOW_MEMORY_STORE=true` |
| `AGENT_ALLOW_MEMORY_STORE` | `false` | `true` lets the agent start in production with the memory store anyway, accepting that the spend cap resets on every cold start |
| `FIRESTORE_PROJECT_ID` | unset | GCP project of the Firestore database; required with `AGENT_STORE=firestore` |
| `FIRESTORE_DATABASE` | `(default)` | Firestore database id |
| `FIRESTORE_EMULATOR_HOST` | unset | `host:port` of a local Firestore emulator; set, the agent talks to it with no credentials |

## Running it locally

Try the chat:

```bash
ANTHROPIC_API_KEY=sk-ant-... pnpm agent:dev
curl -N localhost:8080/chat -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"What agents has Alberto built?"}]}'
```

`pnpm agent:dev` and the tests use the memory store (`NODE_ENV` is not `production`) and need no cloud; running the Docker image locally needs `AGENT_STORE=firestore` or `AGENT_ALLOW_MEMORY_STORE=true`. To try the [shared store](guardrails.md#shared-store), run the Firestore emulator (`gcloud emulators firestore start --host-port=localhost:8081`) and start the agent with `AGENT_STORE=firestore FIRESTORE_PROJECT_ID=demo-agent FIRESTORE_EMULATOR_HOST=localhost:8081`.

Connect Claude Code to the local server:

```bash
claude mcp add --transport http albertocarbonell http://localhost:8080/mcp
```

The deployed server is `https://albertocarbonell.dev/mcp`. It speaks Streamable HTTP and negotiates at most revision 2025-11-25 of the [MCP specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports), so a client that only speaks a later revision can't use it. To poke at it by hand, `npx @modelcontextprotocol/inspector` and connect to the same URL.
