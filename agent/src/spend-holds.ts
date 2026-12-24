// The reservation mechanics shared by the monthly spend cap (`spend-cap.ts`)
// and the daily quota (`daily-quota.ts`): one spend document per limit and
// period, with `spentUsd` and the running requests' `holds`. A request
// reserves its worst case, then settles to what it actually spent, charged in
// full even past the reservation (the worst-case input is an estimate). An
// expired hold is charged at its worst case by the next reservation on the
// document. Why, and when a hold is released: docs/guardrails.md.
//
// A document may also keep a limit per UTC day (`dayLimitUsd`, the daily
// budget), in the same atomic updates: a hold then carries the day its request
// started in, and what it is charged, whenever that is, goes to that day too.
//
// Alert events (`SpendAlerts`, docs/logs-and-alerts.md) are noted under
// `alerted` in the same atomic update that crossed them (a settle, or the
// reservation that charges an expired hold), so each fires once per document.
import { randomUUID } from "node:crypto";
import type { DocumentStore, StoreChange, StoreDocument } from "./document-store";
import { logStoreError } from "./log";
import type { Usage } from "./model";
import { usageCostUsd, type Pricing } from "./pricing";

/**
 * Spend held for one running request, until it settles. Settling is best
 * effort: a store failure is logged, never thrown, as the visitor's answer
 * has already streamed. What can't be settled is charged at its worst case
 * once the reservation expires.
 */
export interface SpendReservation {
  /**
   * Ends the request: charges `usage`, the actual usage of all its model
   * calls, in place of its hold. Only the first call counts. Never throws.
   */
  settle(usage: Usage): Promise<void>;
}

/** Default reservation TTL: longer than any request may run (Cloud Run's request timeout is 5 minutes). */
export const defaultReservationTtlMs = 15 * 60_000;

/** `YYYY-MM-DD` of the UTC day containing `t`. */
export const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);

/** The midnight UTC that ends the day containing `t`. */
export const nextDayStart = (t: number) => {
  const d = new Date(t);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
};

type Spend = {
  spentUsd: number;
  /**
   * What was spent per UTC day (`dayKey`), in a document with a day limit.
   * Absent from one written before there was a daily budget.
   */
  days?: Record<string, number>;
  /** `day` is the UTC day the request started in, in a document with a day limit. */
  holds: Record<string, { usd: number; expireAt: Date; day?: string }>;
  /** Alert events already fired for this document (`SpendAlerts`). */
  alerted: Record<string, boolean>;
};

function readSpend(doc: StoreDocument | undefined): Spend {
  return {
    spentUsd: Number(doc?.spentUsd ?? 0),
    ...(doc?.days !== undefined && { days: { ...(doc.days as Spend["days"]) } }),
    holds: { ...(doc?.holds as Spend["holds"] | undefined) },
    alerted: { ...(doc?.alerted as Spend["alerted"] | undefined) },
  };
}

/**
 * Alert events of a limit, each logged once per document. Noted under
 * `alerted` as `threshold_<percent>` and `refused`.
 */
export type SpendAlerts = {
  /** Shares of the limit, in percent, whose first crossing calls `onThreshold`. */
  thresholdsPercent: readonly number[];
  /** Called once the update that crossed `percent` is written. */
  onThreshold(percent: number, spentUsd: number): void;
  /** Called once the first refusal is noted. */
  onFirstRefusal(spentUsd: number): void;
};

/** Sums of small floats, without the binary noise. */
export const roundUsd = (usd: number) => Math.round(usd * 1e6) / 1e6;

/**
 * Whose spend document it is, as log lines name it. A chat request holds one
 * reservation in each: the spend cap's, which counts for the daily budget too,
 * and the daily quota's.
 */
export type SpendGuard = "spend_cap" | "daily_quota";

const guardNames: Record<SpendGuard, string> = { spend_cap: "Spend cap", daily_quota: "Daily quota" };

export type ReserveOptions = {
  store: DocumentStore;
  /** The spend document of this limit and period. */
  path: string;
  /** The most the period may spend, in USD. */
  limitUsd: number;
  /** The most each UTC day of the period may spend, in USD; unset, days have no limit of their own. */
  dayLimitUsd?: number;
  /** The request's worst-case cost. */
  costUsd: number;
  pricing: Pricing;
  /** When the request arrived (ms since epoch). */
  arrivedAt: number;
  reservationTtlMs: number;
  /** Written on the document, for a Firestore TTL policy to delete it once its period is over. */
  expireAt?: Date;
  /** Whose document this is, in log lines. */
  guard: SpendGuard;
  alerts?: SpendAlerts;
};

/** Adds `usd` to what `spend` has spent, and to its `day` if it has one. */
function charge(spend: Spend, usd: number, day: string | undefined): void {
  spend.spentUsd += usd;
  if (day !== undefined) spend.days = { ...spend.days, [day]: (spend.days?.[day] ?? 0) + usd };
}

/**
 * Charges the holds of `spend` that expired by `t` at their worst case (see
 * the top of this file), each to its own day, and takes them off.
 */
function chargeExpiredHolds(spend: Spend, t: number): void {
  for (const [id, hold] of Object.entries(spend.holds)) {
    if (hold.expireAt.getTime() > t) continue;
    charge(spend, hold.usd, hold.day);
    Reflect.deleteProperty(spend.holds, id);
  }
}

/**
 * The shares of `limitUsd` that `spend` reaches and doesn't note yet, now
 * noted under `spend.alerted`.
 */
function noteCrossedThresholds(spend: Spend, limitUsd: number, alerts: SpendAlerts | undefined): number[] {
  if (!alerts || limitUsd <= 0) return [];
  const crossed = alerts.thresholdsPercent.filter(
    (percent) =>
      spend.spentUsd >= (limitUsd * percent) / 100 && !spend.alerted[`threshold_${percent}`],
  );
  for (const percent of crossed) spend.alerted[`threshold_${percent}`] = true;
  return crossed;
}

/** What an update of a spend document reports, for its alert events. */
type Charged = { crossed: number[]; spentUsd: number };

function fireThresholds(alerts: SpendAlerts | undefined, { crossed, spentUsd }: Charged) {
  for (const percent of crossed) alerts?.onThreshold(percent, roundUsd(spentUsd));
}

/** The reservation, or which limit had no room: the period's (`limitUsd`) or the day's (`dayLimitUsd`). */
export type ReserveResult =
  | { refusedBy: null; reservation: SpendReservation }
  | { refusedBy: "period" | "day" };

/** Whether `costUsd` more fits under `limitUsd`, on top of `spentUsd` and the live `holds`. */
function fits(costUsd: number, limitUsd: number, spentUsd: number, holds: { usd: number }[]): boolean {
  const committed = holds.reduce((sum, hold) => sum + hold.usd, spentUsd);
  return committed < limitUsd && committed + costUsd <= limitUsd;
}

/**
 * Reserves `costUsd` if it fits in what's left of `limitUsd` and of
 * `dayLimitUsd` (what was spent plus the live holds). If both refuse it, the
 * period's limit is the one named. Expired holds are charged first.
 */
export async function reserveSpend(options: ReserveOptions): Promise<ReserveResult> {
  const { store, path, limitUsd, dayLimitUsd, costUsd, arrivedAt, reservationTtlMs, expireAt, alerts } = options;
  const id = randomUUID();
  const day = dayLimitUsd === undefined ? undefined : dayKey(arrivedAt);
  type Reserved = Charged & { outcome: ReserveResult; firstRefusal?: boolean };
  const reserved = await store.update(path, (doc): StoreChange<Reserved> => {
    const spend = readSpend(doc);
    chargeExpiredHolds(spend, arrivedAt);
    // What an expired hold is charged can cross a threshold.
    const crossed = noteCrossedThresholds(spend, limitUsd, alerts);
    const holds = Object.values(spend.holds);
    const write = (result: Reserved): StoreChange<Reserved> => ({
      doc: { ...doc, ...spend, ...(expireAt && { expireAt }) },
      result,
    });
    const refuse = (refusedBy: "period" | "day"): StoreChange<Reserved> => ({
      result: { outcome: { refusedBy }, crossed: [], spentUsd: spend.spentUsd },
    });
    if (!fits(costUsd, limitUsd, spend.spentUsd, holds)) {
      // Only the first refusal writes: to note its alert. Expired holds need
      // no write of their own: they count the same until a write charges them.
      if (!alerts || spend.alerted.refused) return refuse("period");
      spend.alerted.refused = true;
      return write({ outcome: { refusedBy: "period" }, crossed, spentUsd: spend.spentUsd, firstRefusal: true });
    }
    if (day !== undefined && dayLimitUsd !== undefined) {
      const today = holds.filter((hold) => hold.day === day);
      if (!fits(costUsd, dayLimitUsd, spend.days?.[day] ?? 0, today)) return refuse("day");
    }
    spend.holds[id] = {
      usd: costUsd,
      expireAt: new Date(arrivedAt + reservationTtlMs),
      ...(day !== undefined && { day }),
    };
    const outcome = { refusedBy: null, reservation: reservation(options, id, day) };
    return write({ outcome, crossed, spentUsd: spend.spentUsd });
  });
  fireThresholds(alerts, reserved);
  if (reserved.firstRefusal) alerts?.onFirstRefusal(roundUsd(reserved.spentUsd));
  return reserved.outcome;
}

function reservation(
  { store, path, pricing, guard, limitUsd, costUsd, alerts }: ReserveOptions,
  id: string,
  day: string | undefined,
): SpendReservation {
  let settled = false;
  return {
    // Charged to the period, and the day, the request started in.
    async settle(usage) {
      if (settled) return;
      settled = true;
      const usd = usageCostUsd(usage, pricing);
      try {
        const charged = await store.update(path, (doc): StoreChange<Charged> => {
          const spend = readSpend(doc);
          const held = id in spend.holds;
          // No hold: it expired and was charged at its worst case (`costUsd`).
          // Only an overrun past that is left to charge.
          const due = held ? usd : Math.max(0, usd - costUsd);
          if (!held && due === 0) return { result: { crossed: [], spentUsd: spend.spentUsd } };
          Reflect.deleteProperty(spend.holds, id);
          charge(spend, due, day);
          const crossed = noteCrossedThresholds(spend, limitUsd, alerts);
          return { doc: { ...doc, ...spend }, result: { crossed, spentUsd: spend.spentUsd } };
        });
        fireThresholds(alerts, charged);
      } catch (error) {
        // Not rethrown: the visitor's answer has already streamed. The hold
        // stays, and is charged at its worst case once it expires.
        logStoreError("spend_settle", `${guardNames[guard]}: could not settle $${usd} of usage`, error, {
          guard,
          costUsd: usd,
        });
      }
    },
  };
}

/** One reservation over several limits: the request is settled in all of them. */
export function combineReservations(...reservations: SpendReservation[]): SpendReservation {
  return {
    async settle(usage) {
      await Promise.all(reservations.map((r) => r.settle(usage)));
    },
  };
}
