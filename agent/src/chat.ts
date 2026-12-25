// The chat agent: built once from the model, toolset, limits and system
// prompt (`system-prompt.ts`), it estimates a request's worst-case usage and
// runs the tool-use loop: ask the model, run the tools it calls, feed the
// results back, repeat until it answers. Yields provider-neutral events that
// the HTTP layer streams to the browser as-is.
import * as z from "zod";
import {
  chatRequestLimits,
  type ChatErrorCode,
  type ChatEvent,
  type ChatMessage,
  type ChatRole,
  type ChatStopReason,
} from "../../src/shared/chat-contract";
import {
  inputOf,
  ModelUnavailableError,
  type InputUsage,
  type ModelClient,
  type ModelMessage,
  type ModelTool,
  type ToolResult,
  type Usage,
} from "./model";
import { createLinkFilter } from "./link-filter";
import { describeError, logEvent } from "./log";
import { addUsage } from "./pricing";
import { systemPrompt } from "./system-prompt";
import { largestResultChars, ToolInputError, type Toolset } from "./tools";

// The wire contract lives in one module shared with the site.
export type { ChatErrorCode, ChatEvent, ChatMessage, ChatStopReason };

/**
 * What the chat agent yields: the wire events, but its `done` is not signed
 * yet. The HTTP layer signs it (`answer-signing.ts`); the eval runner, which
 * calls the agent directly, never needs a signature.
 */
export type ChatRunEvent =
  | Exclude<ChatEvent, { type: "done" }>
  | Omit<Extract<ChatEvent, { type: "done" }>, "signature">;

/**
 * One message of a chat request as validated. An earlier answer's signature
 * is optional here so a missing one is refused with the same clear error as
 * a wrong one, once the signature is checked (`answer-signing.ts`).
 */
export type ReceivedMessage = { role: ChatRole; content: string; signature?: string };

export const chatLimits = {
  ...chatRequestLimits,
  /** Most model calls in one chat request (each one after the first reads tool results). */
  maxModelCalls: 5,
  /** Most tool calls that run in one chat request, counted across its model calls. */
  maxToolCalls: 5,
  /** Output-token cap per model call (thinking included). */
  maxTokens: 4096,
  /**
   * Output-token budget for the whole request, shared by all its model calls:
   * each call gets min(maxTokens, what's left).
   */
  maxRequestTokens: 8192,
  /** Characters of a tool error's message, which quotes the input the model wrote. */
  maxToolErrorChars: 500,
};

const content = z.string().trim().min(1).max(chatLimits.maxMessageChars);

/**
 * What the browser sends: the visible conversation, ending with the new
 * question, each earlier answer with its signature.
 */
export const chatRequestSchema: z.ZodType<{ messages: ReceivedMessage[] }> = z
  .object({
    messages: z
      .array(
        z.discriminatedUnion("role", [
          z.object({ role: z.literal("user"), content }).strict(),
          z
            .object({
              role: z.literal("assistant"),
              content,
              signature: z.string().max(100).optional(),
            })
            .strict(),
        ]),
      )
      .min(1)
      .max(chatLimits.maxMessages)
      .refine((m) => m[0]?.role === "user", "The first message must be from the user")
      .refine((m) => m.at(-1)?.role === "user", "The last message must be from the user")
      .refine(
        (m) => m.every((msg, i) => i === 0 || msg.role !== m[i - 1].role),
        "Messages must alternate between user and assistant",
      ),
  })
  .strict();

/** The run limits of one chat request; `chatLimits` holds the defaults. */
export type ChatLimits = Pick<typeof chatLimits, "maxModelCalls" | "maxTokens" | "maxRequestTokens">;

export type ChatAgentOptions = {
  model: ModelClient;
  toolset: Toolset;
  /** Each limit left out takes its `chatLimits` default. */
  limits?: Partial<ChatLimits>;
  /** Defaults to the shipped `systemPrompt`; the evals swap it to prove staleness. */
  system?: string;
};

/**
 * One configured chat agent: its estimate and its run share the same model,
 * toolset, limits and system prompt, so they can't disagree.
 */
export type ChatAgent = {
  /**
   * The most one request can spend, reserved against the spend cap before it
   * runs (`spend-cap.ts`). Output is the request's token budget. Input is
   * every model call reading the system prompt, the tools, the conversation
   * and the whole output budget, and every call after the first also reading
   * `maxToolCalls` of the largest result a tool can give. Text is counted at 2
   * characters per token, more tokens than it takes (docs/guardrails.md); the
   * one-sentence errors of calls over `maxToolCalls` are left to that margin.
   */
  worstCaseUsage(messages: ChatMessage[]): Usage;
  /** Answers the conversation, ending with its new question, as chat events. */
  run(messages: ChatMessage[], options?: ChatRunOptions): AsyncGenerator<ChatRunEvent>;
};

export type ChatRunOptions = {
  signal?: AbortSignal;
  /**
   * Called when the run fails because the model gave no answer text, before
   * the `error` event, which is the same as any internal error's. The eval
   * runner uses it to score such a run; nothing of it reaches the stream.
   */
  onEmptyAnswer?: (stopReason: ChatStopReason) => void;
};

/** The model gave no answer text: a failed request, so the page shows its error notice. */
class EmptyAnswerError extends Error {
  constructor(readonly stopReason: ChatStopReason) {
    super(`The model gave no answer text (stop reason: ${stopReason})`);
  }
}

export function createChatAgent({
  model,
  toolset,
  limits = {},
  system = systemPrompt,
}: ChatAgentOptions): ChatAgent {
  const resolved: ChatLimits = {
    maxModelCalls: limits.maxModelCalls ?? chatLimits.maxModelCalls,
    maxTokens: limits.maxTokens ?? chatLimits.maxTokens,
    maxRequestTokens: limits.maxRequestTokens ?? chatLimits.maxRequestTokens,
  };
  const tools = modelTools(toolset);
  const fixedPromptChars = system.length + JSON.stringify(tools).length;
  const toolResultsChars =
    chatLimits.maxToolCalls * Math.max(largestResultChars(toolset), largestErrorChars);
  return {
    worstCaseUsage(messages) {
      const promptChars =
        fixedPromptChars + messages.reduce((sum, m) => sum + m.content.length, 0);
      const perCallInput = Math.ceil(promptChars / 2) + resolved.maxRequestTokens;
      return {
        inputTokens:
          resolved.maxModelCalls * perCallInput +
          (resolved.maxModelCalls - 1) * Math.ceil(toolResultsChars / 2),
        outputTokens: resolved.maxRequestTokens,
      };
    },
    run(messages, options = {}) {
      return runChat({ model, toolset, tools, system, ...resolved, messages, ...options });
    },
  };
}

export const refusalText =
  "Sorry, I can't help with that. I can tell you about Alberto's experience, projects, stack or how to contact him.";

/** User-facing messages of the stream's `error` events, safe to show as-is. */
export const errorMessages: Record<ChatErrorCode, string> = {
  unavailable: "The agent is unavailable right now. Please try again in a minute.",
  internal: "Something went wrong on my side. Please try again.",
};

/** The tools as the model sees them. */
export function modelTools(toolset: Toolset): ModelTool[] {
  return toolset.list().map((tool) => {
    const inputSchema: Record<string, unknown> = z.toJSONSchema(tool.inputSchema);
    delete inputSchema.$schema;
    return { name: tool.name, description: tool.description, inputSchema };
  });
}

/** One run of the loop, with everything the agent resolved once. */
type ChatRun = ChatLimits & ChatRunOptions & {
  model: ModelClient;
  toolset: Toolset;
  tools: ModelTool[];
  system: string;
  messages: ChatMessage[];
};

async function* runChat(options: ChatRun): AsyncGenerator<ChatRunEvent> {
  const { model, toolset, tools, system, maxModelCalls, maxTokens, maxRequestTokens, signal } =
    options;
  const messages: ModelMessage[] = options.messages.map((m) =>
    m.role === "user"
      ? { role: "user", text: m.content }
      : { role: "assistant", text: m.content },
  );
  const total: Usage = { inputTokens: 0, outputTokens: 0 };
  // The model call in progress, to price it if it never reports its usage.
  let inFlight:
    | { callNumber: number; maxTokens: number; input?: InputUsage }
    | undefined;
  let lastInputTokens = 0;
  let toolCallCount = 0;
  // Whether any model call so far wrote text the visitor can see.
  let hasText = false;
  const requireAnswerText = (stopReason: ChatStopReason) => {
    if (!hasText) throw new EmptyAnswerError(stopReason);
  };
  // Every text of the model's goes through it, and so do the tool calls the
  // page prints. The tools and the model itself get the model's own words
  // unfiltered, so the filter changes no request.
  const links = createLinkFilter();

  try {
    for (let callNumber = 1; ; callNumber++) {
      let response;
      let streamed = false;
      const call = {
        callNumber,
        maxTokens: Math.min(maxTokens, maxRequestTokens - total.outputTokens),
      };
      inFlight = call;
      for await (const event of model.stream({
        system,
        messages,
        tools,
        maxTokens: call.maxTokens,
        signal,
      })) {
        if (event.type === "input_usage") {
          inFlight.input = inputOf(event);
        } else if (event.type === "text_delta") {
          if (event.text.trim()) streamed = hasText = true;
          yield* textEvents(links.push(event.text));
        } else {
          response = event.response;
        }
      }
      inFlight = undefined;
      yield* textEvents(links.flush());
      if (!response) throw new Error("Model stream ended without a response");

      lastInputTokens = response.usage.inputTokens;
      addUsage(total, response.usage);
      // Tool events of this call come before its usage, so the browser sees
      // them as soon as they run.
      const wantsTools = response.stopReason === "tool_use" && response.toolCalls.length > 0;
      // Running tools needs another model call to read their results.
      const budgetLeft = total.outputTokens < maxRequestTokens;
      const canRunTools = wantsTools && callNumber < maxModelCalls && budgetLeft;

      const results: ToolResult[] = [];
      if (canRunTools) {
        for (const call of response.toolCalls) {
          yield {
            type: "tool_call",
            id: call.id,
            name: links.filter(call.name),
            input: links.filter(call.input),
          };
          const { result, event } = runTool(toolset, call, ++toolCallCount);
          // An error quotes the input the model wrote, which a visitor can dictate.
          if (!result.isError) links.allow(event.output);
          results.push(result);
          yield event;
        }
      }
      yield { type: "usage", iteration: callNumber, ...response.usage };

      if (!wantsTools) {
        if (response.stopReason === "refusal" && !streamed) {
          hasText = true;
          yield { type: "text", delta: refusalText };
        }
        const stopReason: ChatStopReason =
          response.stopReason === "tool_use" ? "end_turn" : response.stopReason;
        requireAnswerText(stopReason);
        yield { type: "done", stopReason, usage: total };
        return;
      }
      if (!canRunTools) {
        const stopReason: ChatStopReason = budgetLeft ? "max_iterations" : "max_tokens";
        requireAnswerText(stopReason);
        yield { type: "done", stopReason, usage: total };
        return;
      }

      messages.push(
        {
          role: "assistant",
          text: response.text,
          toolCalls: response.toolCalls,
          providerContent: response.providerContent,
        },
        { role: "tool_results", results },
      );
    }
  } catch (error) {
    // Nobody reads an aborted answer, so what is held is dropped with it.
    if (!signal?.aborted) yield* textEvents(links.flush());
    // A call cut off (the visitor left) or failed after the provider accepted
    // it is still billed, but its usage never arrives: charge it
    // conservatively as its whole output cap plus the input it reported (or,
    // if it reported none, the previous call's input, which it includes).
    const billed = inFlight && (signal?.aborted || inFlight.input !== undefined);
    if (inFlight && billed) {
      yield {
        type: "usage",
        iteration: inFlight.callNumber,
        ...(inFlight.input ?? { inputTokens: lastInputTokens }),
        outputTokens: inFlight.maxTokens,
        estimated: true,
      };
    }
    if (signal?.aborted) return;
    if (error instanceof EmptyAnswerError) options.onEmptyAnswer?.(error.stopReason);
    const code: ChatErrorCode =
      error instanceof ModelUnavailableError ? "unavailable" : "internal";
    if (code === "internal") {
      logEvent("ERROR", "chat_failed", "Chat failed", {
        error: describeError(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    }
    yield { type: "error", code, message: errorMessages[code] };
  }
}

/** `delta` as a text event; none when the link filter is holding it all back. */
const textEvents = (delta: string): ChatRunEvent[] => (delta ? [{ type: "text", delta }] : []);

/** A tool error as the model reads it, its message cut at `maxToolErrorChars`. */
const toolError = (message: string) => ({ error: message.slice(0, chatLimits.maxToolErrorChars) });

/** The longest a tool error gets as JSON, where a control character takes six. */
const largestErrorChars = JSON.stringify(
  toolError("\0".repeat(chatLimits.maxToolErrorChars)),
).length;

function runTool(
  toolset: Toolset,
  call: { id: string; name: string; input: unknown },
  /** Which tool call of the chat request this is, from 1. */
  toolCallNumber: number,
): { result: ToolResult; event: Extract<ChatRunEvent, { type: "tool_result" }> } {
  let output: unknown;
  let isError = false;
  try {
    if (toolCallNumber > chatLimits.maxToolCalls) {
      throw new ToolInputError(
        `Not run: at most ${chatLimits.maxToolCalls} tool calls per question. Answer with the results you already have.`,
      );
    }
    output = toolset.call(call.name, call.input);
  } catch (error) {
    if (!(error instanceof ToolInputError)) throw error;
    isError = true;
    output = toolError(error.message);
  }
  return {
    result: { callId: call.id, output: JSON.stringify(output), isError },
    event: { type: "tool_result", id: call.id, name: call.name, isError, output },
  };
}
