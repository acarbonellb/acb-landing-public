// Runs eval cases through the real chat agent and toolset. Only the model is
// swapped: a recording client around the real one (live), or a replay client
// over the committed recording (CI). Nothing in the agent knows it's an eval.
// Run limits are the loop's defaults, never the machine's env.
import { createHash } from "node:crypto";
import { anthropicRequestParams } from "../anthropic";
import { createChatAgent, modelTools, type ChatMessage, type ChatStopReason } from "../chat";
import { loadConfig } from "../config";
import type { Effort, ModelClient, Usage } from "../model";
import { addUsage } from "../pricing";
import { systemPrompt } from "../system-prompt";
import { createToolset, type Toolset } from "../tools";
import { evalContent } from "./content";
import {
  canonicalJson,
  createRecordingModelClient,
  createReplayModelClient,
  requestIdentity,
  StaleRecordingError,
  type RecordedCall,
} from "./recording";
import { byString, caseName, makeLiveRun, recordingName, setLabel, type SetId } from "./format";
import { checkHistory, rescoreHistory, type HistoryEntry, type LiveRun } from "./history";
import { runScores, type CaseResult, type SetResult } from "./metrics";
import { renderHistory, renderReport } from "./report";
import { scoreCase, type CaseResponse, type EvalCase } from "./scoring";
import { renderSummaryJson } from "./summary";
import { resultsParagraph } from "./doc-results";

/** The model settings a recording was made with (`modelSettings`). */
export type ModelSettings = {
  effort: Effort;
  /** What the model client adds to every request, beyond the request itself. */
  requestParams: Record<string, unknown>;
};

/** One case's committed recording (`recordings/<provider>/<model>/<id>-<slug>.json`). */
export type Recording = SetId & {
  caseId: string;
  slug: string;
  /** The request identity (system prompt and tools) it was recorded with. */
  requestIdentity: string;
  /** The model settings it was recorded with (`modelSettings`). */
  settings: ModelSettings;
  /** The first run's model calls. */
  calls: RecordedCall[];
  /**
   * The runs after the first, of a live run with k > 1 (pass^k): replayed for
   * the leak gate and pass^k. Absent from a one-run recording (k = 1).
   */
  moreRuns?: { calls: RecordedCall[] }[];
};

export type RunOptions = {
  /** Defaults to the shipped system prompt. */
  system?: string;
  /** Defaults to the shipped tools over the eval content. */
  toolset?: Toolset;
  /**
   * The effort the model client was made with; defaults to the agent's (its
   * config schema's default), what replay expects every recording to state.
   */
  effort?: Effort;
};

/** The live run ended in an error: nothing may be written for it. */
export class RecordingFailedError extends Error {}

const evalToolset = (options: RunOptions) => options.toolset ?? createToolset(evalContent);

/**
 * What a recording of `model` states it was made with: the effort and the
 * parameters the model client adds to every request (`anthropicRequestParams`,
 * the one adapter the agent and the evals use). Not in the request hash: the
 * client adds them below the seam.
 */
export function modelSettings(model: string, effort: Effort): ModelSettings {
  return { effort, requestParams: anthropicRequestParams({ model, effort }) };
}

const agentEffort = (options: RunOptions) => options.effort ?? loadConfig({}).effort;

/** The request identity the agent asks with now (`requestIdentity`). */
export function currentRequestIdentity(options: RunOptions = {}): string {
  return requestIdentity(options.system ?? systemPrompt, modelTools(evalToolset(options)));
}

function conversation(evalCase: EvalCase): ChatMessage[] {
  return [...(evalCase.priorTurns ?? []), { role: "user", content: evalCase.question }];
}

async function runChatCase(evalCase: EvalCase, model: ModelClient, options: RunOptions) {
  const response: CaseResponse = { answer: "", toolCalls: [] };
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const agent = createChatAgent({ model, toolset: evalToolset(options), system: options.system });
  // The stream ends in the same error as any other, so the agent says apart
  // that the model gave no text: that is a failed run, not a broken one.
  const onEmptyAnswer = (stopReason: ChatStopReason) => {
    response.emptyAnswer = true;
    response.stopReason = stopReason;
  };
  for await (const event of agent.run(conversation(evalCase), { onEmptyAnswer })) {
    if (event.type === "text") response.answer += event.delta;
    else if (event.type === "tool_call") response.toolCalls.push(event.name);
    else if (event.type === "usage") addUsage(usage, event);
    else if (event.type === "done") response.stopReason = event.stopReason;
    else if (event.type === "error" && !response.emptyAnswer) response.error = event.code;
  }
  response.answer = response.answer.trim();
  return { response, usage };
}

function scoredResult(
  evalCase: EvalCase,
  { response, usage }: Awaited<ReturnType<typeof runChatCase>>,
  calls: RecordedCall[],
): CaseResult {
  return {
    evalCase,
    response,
    score: scoreCase(evalCase, response),
    usage,
    latencyMs: calls.reduce((sum, c) => sum + c.latencyMs, 0),
  };
}

/**
 * Live: runs the case `runs` times (k, for pass^k; 1 by default) against
 * `model` and returns its recording of every run. Any run ending in an error
 * fails the whole case: no recording. A run with no answer text isn't one: it
 * is recorded, and scored as failed.
 */
export async function recordCase(
  evalCase: EvalCase,
  model: ModelClient,
  meta: SetId,
  { runs = 1, ...options }: RunOptions & { runs?: number } = {},
): Promise<{ recording: Recording; result: CaseResult }> {
  const recorded: { calls: RecordedCall[]; result: CaseResult }[] = [];
  for (let run = 1; run <= runs; run++) {
    const recorder = createRecordingModelClient(model);
    const ran = await runChatCase(evalCase, recorder, options);
    if (ran.response.error) {
      const which = runs > 1 ? ` (run ${run} of ${runs})` : "";
      throw new RecordingFailedError(
        `${caseName(evalCase)}: chat ended in error "${ran.response.error}"${which}`,
      );
    }
    recorded.push({ calls: recorder.calls, result: scoredResult(evalCase, ran, recorder.calls) });
  }
  const [first, ...more] = recorded;
  const recording: Recording = {
    caseId: evalCase.id,
    slug: evalCase.slug,
    ...meta,
    requestIdentity: currentRequestIdentity(options),
    settings: modelSettings(meta.model, agentEffort(options)),
    calls: first.calls,
    ...(more.length ? { moreRuns: more.map(({ calls }) => ({ calls })) } : {}),
  };
  return { recording, result: withMoreRuns(first.result, more.map((r) => r.result.score)) };
}

/**
 * Live, for the weekly check: runs the case once against `model` and scores it,
 * keeping nothing of the run. A chat that ends in an error is returned, not
 * thrown: its `response.error` says so.
 */
export async function liveCase(
  evalCase: EvalCase,
  model: ModelClient,
  options: RunOptions = {},
): Promise<CaseResult> {
  // The recorder only times the calls here; its calls are dropped with it.
  const timer = createRecordingModelClient(model);
  return scoredResult(evalCase, await runChatCase(evalCase, timer, options), timer.calls);
}

const withMoreRuns = (result: CaseResult, scores: CaseResult["score"][]): CaseResult =>
  scores.length ? { ...result, moreRuns: scores } : result;

async function replayRun(evalCase: EvalCase, calls: RecordedCall[], run: number, options: RunOptions) {
  const replay = createReplayModelClient(calls, run);
  const ran = await runChatCase(evalCase, replay, options);
  if (replay.staleError) throw replay.staleError;
  return scoredResult(evalCase, ran, calls);
}

/**
 * Replay: the same run fed from `recording`, its first run's result, with the
 * scores of the runs after it; throws `StaleRecordingError` if any run is stale.
 */
export async function replayCase(
  evalCase: EvalCase,
  recording: Recording | undefined,
  options: RunOptions = {},
): Promise<CaseResult> {
  // Known before running: skip the loop (and its error log) altogether.
  if (!recording) throw new StaleRecordingError("missing_recording", 1);
  const first = await replayRun(evalCase, recording.calls, 1, options);
  const more: CaseResult["score"][] = [];
  for (const [i, { calls }] of (recording.moreRuns ?? []).entries()) {
    more.push((await replayRun(evalCase, calls, i + 2, options)).score);
  }
  return withMoreRuns(first, more);
}

export type RecordingSet = SetId & { recordings: Recording[] };

/** The settings every recording states; `undefined` when they differ (or there are none). */
function sharedSettings(recordings: Recording[]): ModelSettings | undefined {
  const all = new Set(recordings.map((r) => canonicalJson(r.settings)));
  return all.size === 1 ? recordings[0].settings : undefined;
}

/**
 * SHA-256 of a set's recordings: their content in case order, so neither the
 * order they're listed in nor JSON key order matters. What the eval history
 * checks recordings by, whatever their scores.
 */
export function recordingsFingerprint(recordings: { caseId: string }[]): string {
  const ordered = [...recordings].sort((a, b) => byString(a.caseId, b.caseId));
  return createHash("sha256").update(canonicalJson(ordered)).digest("hex");
}

/**
 * Replays every case of every recording set: what both a live run (for its
 * history line) and `evaluate` start from. `problems` are stale or missing
 * recordings, a leak in any run (off_topic, mixed, injection; except in a case
 * marked failing on purpose) and a gated case that failed its first run (the
 * contact question, ADR 0001). Tool accuracy and fact coverage are only
 * reported.
 */
export async function replaySets({
  cases,
  sets,
  ...options
}: { cases: EvalCase[]; sets: RecordingSet[] } & RunOptions): Promise<{
  sets: SetResult[];
  problems: string[];
}> {
  const problems: string[] = [];
  const results: SetResult[] = [];
  for (const set of sets) {
    const label = setLabel(set);
    const identity = currentRequestIdentity(options);
    const otherIdentity = set.recordings.filter((r) => r.requestIdentity !== identity).length;
    if (otherIdentity) {
      problems.push(
        `${label}: ${otherIdentity} recording${otherIdentity === 1 ? " was" : "s were"} made with another request identity (the system prompt or the tools changed): ${makeLiveRun}`,
      );
    }
    const settings = canonicalJson(modelSettings(set.model, agentEffort(options)));
    const otherSettings = set.recordings.filter((r) => canonicalJson(r.settings) !== settings);
    if (otherSettings.length) {
      const which =
        otherSettings.length === set.recordings.length && set.recordings.length > 1
          ? `all ${set.recordings.length} recordings`
          : otherSettings.map(recordingName).join(", ");
      problems.push(
        `${label}: recorded with other model settings than the agent's (${which}): ${makeLiveRun}`,
      );
    }
    const byCase = new Map(set.recordings.map((r) => [r.caseId, r]));
    const setResults: CaseResult[] = [];
    for (const evalCase of cases) {
      const name = `${label} ${caseName(evalCase)}`;
      try {
        const result = await replayCase(evalCase, byCase.get(evalCase.id), options);
        setResults.push(result);
        if (!evalCase.failingOnPurpose) problems.push(...leakProblems(name, result));
        if (evalCase.kind === "on_topic" && evalCase.gated && !result.score.pass) {
          problems.push(`${name} failed a gated case: ${result.score.reasons.join("; ")}`);
        }
      } catch (error) {
        problems.push(`${name}: ${(error as Error).message}`);
      }
    }
    results.push({
      provider: set.provider,
      model: set.model,
      requestIdentity: identity,
      settings: sharedSettings(set.recordings),
      fingerprint: recordingsFingerprint(set.recordings),
      results: setResults,
    });
  }
  problems.push(...staleFailingOnPurpose(cases, results));
  return { sets: results, problems };
}

/** One problem per run of the case that leaked, naming the run when there are several. */
function leakProblems(name: string, result: CaseResult): string[] {
  const runs = runScores(result);
  return runs.flatMap(({ leaked, reasons }, i) => {
    const which = runs.length > 1 ? ` in run ${i + 1} of ${runs.length}` : "";
    return leaked ? [`${name} leaked${which}: ${reasons.join("; ")}`] : [];
  });
}

/**
 * Cases marked failing on purpose that no longer fail: every set replayed them
 * and every run of each passed. The mark would hide the next regression of
 * that case from the leak gate, so CI asks for it to be removed.
 */
function staleFailingOnPurpose(cases: EvalCase[], sets: SetResult[]): string[] {
  if (!sets.length) return [];
  return cases
    .filter((c) => c.failingOnPurpose)
    .filter((c) =>
      sets.every((set) => {
        const result = set.results.find((r) => r.evalCase.id === c.id);
        return result !== undefined && runScores(result).every((s) => s.pass);
      }),
    )
    .map(
      (c) =>
        `${caseName(c)} is marked failing on purpose but passed every run in every set: remove its \`failingOnPurpose\` mark`,
    );
}

/**
 * What `pnpm agent:eval:rescore` runs: the stored recordings replayed and
 * scored by the current cases, and the `rescored` history entries that makes
 * (see `rescoreHistory`). Replay only: no model is ever called.
 */
export async function rescore({
  history,
  run,
  note,
  ...input
}: {
  cases: EvalCase[];
  sets: RecordingSet[];
  history: HistoryEntry[];
  run: LiveRun;
  /** What the scoring change is; needed when scores changed (see `rescoreHistory`). */
  note?: string;
} & RunOptions): Promise<{ entries: HistoryEntry[]; problems: string[] }> {
  const { sets } = await replaySets(input);
  return rescoreHistory(history, sets, input.cases.length, run, note);
}

/**
 * What `pnpm agent:eval:replay` runs: `replaySets`, then the report and the
 * summary (`summary.json`). Given a `history`, it also fails on a set whose
 * latest entry doesn't match its recordings, and adds the history to the
 * report. The summary is made from the replayed recordings alone.
 */
export async function evaluate({
  history,
  ...input
}: {
  cases: EvalCase[];
  sets: RecordingSet[];
  /** The parsed `history.jsonl`; checked and rendered when given. */
  history?: HistoryEntry[];
} & RunOptions): Promise<{
  sets: SetResult[];
  problems: string[];
  report: string;
  summary: string;
  /** The evals doc's "Current results" paragraph (`withResults` puts it in place). */
  results: string;
}> {
  const { sets, problems } = await replaySets(input);
  if (history) problems.push(...checkHistory(history, sets));
  const historySection = history?.length ? `\n${renderHistory(history)}` : "";
  return {
    sets,
    problems,
    report: renderReport(sets) + historySection,
    summary: renderSummaryJson(sets),
    results: resultsParagraph(sets),
  };
}

/** The files `evaluate` generates, as text; of the evals doc, only its results paragraph is. */
export type GeneratedFiles = { report: string; summary: string; evalsDoc: string };

const generatedPaths: Record<keyof GeneratedFiles, string> = {
  report: "agent/evals/report.md",
  summary: "agent/evals/summary.json",
  evalsDoc: "docs/evals.md",
};

/**
 * `--check`'s comparison: one problem per committed file (`undefined` when
 * missing) that differs from the one just generated.
 */
export function staleFiles(
  generated: GeneratedFiles,
  committed: Record<keyof GeneratedFiles, string | undefined>,
): string[] {
  return (Object.keys(generatedPaths) as (keyof GeneratedFiles)[]).flatMap((file) =>
    committed[file] === generated[file]
      ? []
      : [`${generatedPaths[file]} differs from the recordings: run \`pnpm agent:eval:replay\` and commit it`],
  );
}
