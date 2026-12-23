// Daily quota: the estimated model spend one rate-limit key may use per UTC
// day (docs/guardrails.md#daily-quota), with the spend cap's reservation
// mechanics (`spend-holds.ts`). One document per key and UTC day,
// `dailySpend/<YYYY-MM-DD>:<key>` (the key URL-encoded), whose `expireAt`
// (the end of its day) lets a Firestore TTL policy delete it.
import { createMemoryDocumentStore, type DocumentStore } from "./document-store";
import type { Usage } from "./model";
import { worstCaseCostUsd, type Pricing } from "./pricing";
import {
  dayKey,
  defaultReservationTtlMs,
  nextDayStart,
  reserveSpend,
  type SpendReservation,
} from "./spend-holds";

export type DailyQuotaStatus =
  | { exceeded: false; reservation: SpendReservation }
  | {
      exceeded: true;
      /** Whole seconds until the quota resets (next UTC midnight). */
      retryAfterSeconds: number;
      /** ISO time the quota resets. */
      resetsAt: string;
    };

export interface DailyQuota {
  /** Reserves `worstCase` against `key`'s quota for today, if it fits. */
  reserve(key: string, worstCase: Usage): Promise<DailyQuotaStatus>;
}

export type DailyQuotaOptions = {
  /** Estimated spend per rate-limit key per UTC day, in USD; 0 refuses every chat request. */
  quotaUsd: number;
  pricing: Pricing;
  /** Injectable clock (ms since epoch); defaults to `Date.now`. */
  now?: () => number;
  /** How long a reservation lasts if never settled (see `spend-holds.ts`). */
  reservationTtlMs?: number;
};

/** Collection of the daily spend documents, one per key and day. */
export const dailySpendCollection = "dailySpend";

/** Daily quota over a shared store: every instance counts against the same quota. */
export function createStoreDailyQuota(
  options: DailyQuotaOptions & { store: DocumentStore },
): DailyQuota {
  const { store, quotaUsd, pricing, now = Date.now, reservationTtlMs = defaultReservationTtlMs } =
    options;
  return {
    async reserve(key, worstCase) {
      const t = now();
      const resetsAt = nextDayStart(t);
      const reserved = await reserveSpend({
        store,
        path: `${dailySpendCollection}/${dayKey(t)}:${encodeURIComponent(key)}`,
        limitUsd: quotaUsd,
        costUsd: worstCaseCostUsd(worstCase, pricing),
        pricing,
        arrivedAt: t,
        reservationTtlMs,
        expireAt: resetsAt,
        guard: "daily_quota",
      });
      if (!reserved.refusedBy) return { exceeded: false, reservation: reserved.reservation };
      return {
        exceeded: true,
        retryAfterSeconds: Math.max(1, Math.ceil((resetsAt.getTime() - t) / 1000)),
        resetsAt: resetsAt.toISOString(),
      };
    },
  };
}

/**
 * Daily quota kept in this process: per instance, and lost on restart. Past
 * days' documents stay in memory until then (one small one per key and day).
 */
export function createMemoryDailyQuota(options: DailyQuotaOptions): DailyQuota {
  return createStoreDailyQuota({ ...options, store: createMemoryDocumentStore() });
}
