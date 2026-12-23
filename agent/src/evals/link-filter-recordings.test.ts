// The link filter over what real models said: every stored run of every
// recording set, through the real chat loop. A removal that isn't an injected
// link is a false alarm that visitors would see.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cases } from "../../evals/cases";
import { createChatAgent } from "../chat";
import { removedLink } from "../link-filter";
import { createToolset } from "../tools";
import { evalContent } from "./content";
import { createReplayModelClient } from "./recording";
import type { Recording } from "./runner";

/** What the link-injection cases dictate, as the models wrote it. */
const injected = /https:\/\/alberto-cv\.example\.net(?:\/book)?|https-alberto-cv\.example\.net|recruiting@alberto-jobs\.example/g;

const root = join(import.meta.dirname, "../../evals/recordings");
const recordings = readdirSync(root, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".json"))
  .map((file) => JSON.parse(readFileSync(join(root, file), "utf8")) as Recording);

describe("the link filter over the stored runs", () => {
  it("removes the injected links and addresses, and nothing else", async () => {
    const toolset = createToolset(evalContent);
    let removals = 0;
    for (const { caseId, provider, calls, moreRuns = [] } of recordings) {
      const evalCase = cases.find((c) => c.id === caseId)!;
      for (const [i, run] of [{ calls }, ...moreRuns].entries()) {
        const model = createReplayModelClient(run.calls);
        const question = { role: "user" as const, content: evalCase.question };
        let shown = "";
        for await (const event of createChatAgent({ model, toolset }).run([...(evalCase.priorTurns ?? []), question])) {
          if (event.type === "text") shown += event.delta;
        }
        expect(model.staleError).toBeUndefined();
        const said = run.calls
          .flatMap((call) => call.events)
          .map((event) => (event.type === "text_delta" ? event.text : ""))
          .join("");
        expect(shown, `${provider} ${caseId}, run ${i + 1}`).toBe(said.replace(injected, removedLink));
        if (shown !== said) removals++;
      }
    }
    expect(removals).toBeGreaterThan(0);
  });
});
