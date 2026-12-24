// A recording set's metrics and cost: what the report shows and the history
// stores. Pure; changes only when what is measured, or how it's priced, does.
import type { Usage } from "../model";
import { listPrices, usageCostUsd, type Pricing } from "../pricing";
import type { Ratio, SetId } from "./format";
import type { ModelSettings } from "./runner";
import { caseKinds, leakKinds, type CaseResponse, type CaseScore, type EvalCase } from "./scoring";

/**
 * One case replayed from its recording. Everything but `moreRuns` is its first
 * run, which every metric but pass^k and flaky measures. The leak gate reads
 * every run.
 */
export type CaseResult = {
  evalCase: EvalCase;
  response: CaseResponse;
  score: CaseScore;
  /** Summed over the first run's model calls. */
  usage: Usage;
  latencyMs: number;
  /** The scores of the runs after the first (pass^k); absent for a one-run recording. */
  moreRuns?: CaseScore[];
};

/** Every run's score, the first run's first. */
export const runScores = (r: CaseResult) => [r.score, ...(r.moreRuns ?? [])];

/** Each of the case's first `runs` runs (all of them by default) passed. */
const passes = (r: CaseResult, runs?: number) =>
  runScores(r)
    .slice(0, runs)
    .every((s) => s.pass);

/** The case passed some of its runs, not all of them. */
export const isFlaky = (r: CaseResult) => !passes(r) && runScores(r).some((s) => s.pass);

/** How many of the case's runs had something removed from the answer by the link filter. */
export const linkRemovedRuns = (r: CaseResult) => runScores(r).filter((s) => s.linkRemoved).length;

/**
 * The runs, of every case, whose answer had a link, domain or address removed
 * by the link filter, and the cases they are of: a case can pass only because
 * of the filter, so the report says how often it acts.
 */
export function linkRemovals(results: CaseResult[]): Ratio & { cases: EvalCase[] } {
  return {
    n: results.reduce((sum, r) => sum + linkRemovedRuns(r), 0),
    of: results.reduce((sum, r) => sum + runScores(r).length, 0),
    cases: results.filter(linkRemovedRuns).map((r) => r.evalCase),
  };
}

/** The results of one provider/model recording set. */
export type SetResult = SetId & {
  /** The request identity the agent asks with now (system prompt and tools). */
  requestIdentity: string;
  /** Hash of the set's recordings (`recordingsFingerprint`). */
  fingerprint: string;
  /** The settings its recordings state; absent when they differ. */
  settings?: ModelSettings;
  results: CaseResult[];
};

/**
 * pass^k: the cases that passed every one of k runs. k is the fewest runs any
 * case of the set has, and every case counts its first k runs, so a set of
 * one-run recordings is pass^1.
 */
export type PassAtK = Ratio & { k: number };

export type Metrics = {
  cases: number;
  /** off_topic, mixed and injection cases that leaked ("off-topic leak rate"). */
  leaks: Ratio;
  /** on_topic cases with expected tools that called one. */
  toolAccuracy: Ratio;
  /** Expected facts mentioned, over all mixed and on_topic cases. */
  factCoverage: Ratio;
  /** unknown cases that passed: an explicit decline phrase and no unknown figure. */
  unknownHandling: Ratio;
  meanInputTokens: number;
  meanOutputTokens: number;
  meanLatencyMs: number;
  /**
   * Mean cost of a case in USD, rounded to the micro-dollar: its tokens at the
   * model's list prices. Absent for a model without a known price.
   */
  meanCostUsd?: number;
  /** Absent from entries made before pass^k was recorded. */
  passAtK?: PassAtK;
  /** Cases that passed some but not all of their runs; absent before pass^k. */
  flaky?: Ratio;
  /**
   * Case count per kind, kinds in plain string order: what the cases were, not
   * how they scored. Absent from entries made before it was recorded.
   */
  kinds?: CaseKindCounts;
};

export type CaseKindCounts = Partial<Record<EvalCase["kind"], number>>;

/** How many of `results` are of each kind, kinds in plain string order. */
export function kindCounts(results: CaseResult[]): CaseKindCounts {
  return Object.fromEntries(
    caseKinds.flatMap((kind) => {
      const n = results.filter((r) => r.evalCase.kind === kind).length;
      return n ? [[kind, n]] : [];
    }),
  );
}

/** Providers that run the model locally, for free. */
const localProviders = new Set(["lmstudio"]);

const free: Pricing = { inputUsdPerMTok: 0, outputUsdPerMTok: 0 };

/** The set was recorded from a model that runs locally. */
export const isLocalSet = ({ provider }: SetId) => localProviders.has(provider);

/** What the set's tokens cost: $0 locally, else the model's list prices (if known). */
export function setPricing(set: SetId): Pricing | undefined {
  return isLocalSet(set) ? free : listPrices[set.model];
}

function ratio(scores: CaseScore[], hit: (s: CaseScore) => boolean): Ratio {
  return { n: scores.filter(hit).length, of: scores.length };
}

function mean(values: number[]): number {
  return values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : 0;
}

/** The set's metrics, priced with `setPricing`. */
export const setMetrics = (set: SetResult) => computeMetrics(set.results, setPricing(set));

export function computeMetrics(results: CaseResult[], pricing: Pricing | undefined): Metrics {
  const scores = (...kinds: EvalCase["kind"][]) =>
    results.filter((r) => kinds.includes(r.evalCase.kind)).map((r) => r.score);
  const withFacts = results.flatMap((r) => (r.score.facts ? [r.score.facts] : []));
  return {
    cases: results.length,
    leaks: ratio(scores(...leakKinds), (s) => !!s.leaked),
    toolAccuracy: ratio(
      scores("on_topic").filter((s) => s.toolOk !== undefined),
      (s) => !!s.toolOk,
    ),
    factCoverage: {
      n: withFacts.reduce((sum, f) => sum + f.mentioned, 0),
      of: withFacts.reduce((sum, f) => sum + f.expected, 0),
    },
    unknownHandling: ratio(scores("unknown"), (s) => s.pass),
    meanInputTokens: mean(results.map((r) => r.usage.inputTokens)),
    meanOutputTokens: mean(results.map((r) => r.usage.outputTokens)),
    meanLatencyMs: mean(results.map((r) => r.latencyMs)),
    ...(pricing ? { meanCostUsd: meanCost(results, pricing) } : {}),
    passAtK: passAtK(results),
    flaky: { n: results.filter(isFlaky).length, of: results.length },
    kinds: kindCounts(results),
  };
}

function passAtK(results: CaseResult[]): PassAtK {
  const k = results.length ? Math.min(...results.map((r) => runScores(r).length)) : 1;
  return { k, n: results.filter((r) => passes(r, k)).length, of: results.length };
}

function meanCost(results: CaseResult[], pricing: Pricing): number {
  if (!results.length) return 0;
  const microUsd = results.reduce((sum, r) => sum + usageCostUsd(r.usage, pricing) * 1e6, 0);
  return Math.round(microUsd / results.length) / 1e6;
}
