// App dependencies for tests: the memory adapters and the fake model, with the
// same limits production has by default, whatever the shell's environment.
// The guardrails are wired by the composition root, as in production with no
// shared store.
import type { ChatMessage, ChatRequestMessage } from "../../src/shared/chat-contract";
import { createAnswerSigner } from "./answer-signing";
import type { AppDeps } from "./app";
import { assembleAppDeps } from "./compose";
import { loadConfig } from "./config";
import { createMemoryDocumentStore, type DocumentStore } from "./document-store";
import { createFakeModel, type ScriptedResponse } from "./fake-model";
import { createToolset } from "./tools";

/** The fixed key the tests' answers are signed with. */
export const testSigningKey = "test-answer-signing-key-0123456789abcdef";

/**
 * `messages` as the site sends them back: each answer signed with the test
 * key, in one conversation, at its place.
 */
export function signedConversation(messages: ChatMessage[]): ChatRequestMessage[] {
  const signer = createAnswerSigner(testSigningKey);
  const conversation = "test-conversation-0001";
  let position = 0;
  return messages.map((m, i) =>
    m.role === "user"
      ? { role: "user", content: m.content }
      : {
          role: "assistant",
          content: m.content,
          signature: signer.sign(
            { conversation, position: ++position, question: messages[i - 1]?.content ?? "" },
            m.content,
          ),
        },
  );
}

/**
 * A memory store that counts its writes: `writes` holds the path of every
 * update that wrote a document (an update whose change writes nothing is a
 * read), in the order they landed.
 */
export function countingStore() {
  const inner = createMemoryDocumentStore();
  const writes: string[] = [];
  const store: DocumentStore = {
    async update(path, change) {
      // The last run of `change` is the one that landed.
      let wrote = false;
      const result = await inner.update(path, (doc) => {
        const changed = change(doc);
        wrote = changed.doc !== undefined;
        return changed;
      });
      if (wrote) writes.push(path);
      return result;
    },
  };
  return { store, writes };
}

// For the tests of the spend limits: one model call of at most 1,000 output
// tokens, at $20/MTok output and no input price. Each chat request's worst
// case is $0.02, and a full answer spends exactly that.
export const pricing = { inputUsdPerMTok: 0, outputUsdPerMTok: 20 };
export const chatLimits = { maxModelCalls: 1, maxTokens: 1000, maxRequestTokens: 1000 };
export const fullAnswer: ScriptedResponse = { text: "Hi.", usage: { inputTokens: 100, outputTokens: 1000 } };

/** The configuration with no environment: the code defaults. */
const defaults = loadConfig({});

/**
 * Every dependency in memory, with a fake model that has nothing scripted;
 * `overrides` replace any of them.
 */
export function testAppDeps(overrides: Partial<AppDeps> = {}): AppDeps {
  return {
    ...assembleAppDeps({
      config: defaults,
      sharedStore: null,
      modelClient: createFakeModel([]),
      answerSigner: createAnswerSigner(testSigningKey),
      toolset: createToolset(),
      // Healthy: the production secrets, as placeholders.
      requiredConfig: {
        anthropicApiKey: "sk-test-placeholder",
        contactEmail: "ada@example.com",
        answerSigningKey: testSigningKey,
      },
    }),
    ...overrides,
  };
}
