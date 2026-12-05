import { AppDataSource } from '../data-source';

/**
 * AI cost for one calendar month, from the ai_usage table: total, median
 * family, 90th percentile, by purpose, by plan, and every family sorted by
 * cost. Shared by scripts/aiCostReport.ts and the admin dashboard.
 * Families are identified by id and parent email only.
 */

export interface AiCostReport {
  month: string;
  totalUsd: number;
  calls: number;
  families: number;
  medianFamilyUsd: number;
  p90FamilyUsd: number;
  maxFamilyUsd: number;
  byPurpose: Array<{ purpose: string; usd: number; calls: number; failed: number }>;
  byPlan: Array<{ plan: string | null; usd: number; families: number }>;
  perFamily: Array<{ familyId: string | null; parentEmails: string[]; usd: number; calls: number; plans: string[] }>;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

/** "2026-12" → [from, to) in UTC; anything else → the current month. */
export function monthRange(month?: string, now = new Date()): { label: string; from: Date; to: Date } {
  const valid = month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
  const [year, mon] = valid ? month.split('-').map(Number) : [now.getUTCFullYear(), now.getUTCMonth() + 1];
  return {
    label: `${year}-${String(mon).padStart(2, '0')}`,
    from: new Date(Date.UTC(year, mon - 1, 1)),
    to: new Date(Date.UTC(year, mon, 1)),
  };
}

export async function buildAiCostReport(month?: string): Promise<AiCostReport> {
  const { label, from, to } = monthRange(month);

  const perFamilyRows: Array<{ familyId: string | null; usd: string; calls: string; plans: string | null; emails: string[] | null }> =
    await AppDataSource.query(
      `SELECT u."familyId", SUM(u."costUsd") AS usd, COUNT(*) AS calls,
              STRING_AGG(DISTINCT u.plan, ',') AS plans,
              (SELECT ARRAY_AGG(p.email ORDER BY p.email) FROM users p
                WHERE p."familyId" = u."familyId" AND p.role = 'parent' AND p.email IS NOT NULL) AS emails
         FROM ai_usage u
        WHERE u."createdAt" >= $1 AND u."createdAt" < $2
        GROUP BY u."familyId"
        ORDER BY usd DESC`,
      [from, to],
    );
  const byPurpose: Array<{ purpose: string; usd: string; calls: string; failed: string }> = await AppDataSource.query(
    `SELECT purpose, SUM("costUsd") AS usd, COUNT(*) AS calls, COUNT(*) FILTER (WHERE NOT succeeded) AS failed
       FROM ai_usage WHERE "createdAt" >= $1 AND "createdAt" < $2 GROUP BY purpose ORDER BY usd DESC`,
    [from, to],
  );
  const byPlan: Array<{ plan: string | null; usd: string; families: string }> = await AppDataSource.query(
    `SELECT plan, SUM("costUsd") AS usd, COUNT(DISTINCT "familyId") AS families
       FROM ai_usage WHERE "createdAt" >= $1 AND "createdAt" < $2 GROUP BY plan ORDER BY usd DESC`,
    [from, to],
  );

  const perFamily = perFamilyRows.map((r) => ({
    familyId: r.familyId,
    parentEmails: r.emails ?? [],
    usd: Number(r.usd),
    calls: Number(r.calls),
    plans: r.plans ? r.plans.split(',') : [],
  }));
  const costs = perFamily.filter((r) => r.familyId).map((r) => r.usd).sort((a, b) => a - b);

  return {
    month: label,
    totalUsd: perFamily.reduce((sum, r) => sum + r.usd, 0),
    calls: perFamily.reduce((sum, r) => sum + r.calls, 0),
    families: costs.length,
    medianFamilyUsd: percentile(costs, 0.5),
    p90FamilyUsd: percentile(costs, 0.9),
    maxFamilyUsd: costs[costs.length - 1] ?? 0,
    byPurpose: byPurpose.map((r) => ({ purpose: r.purpose, usd: Number(r.usd), calls: Number(r.calls), failed: Number(r.failed) })),
    byPlan: byPlan.map((r) => ({ plan: r.plan, usd: Number(r.usd), families: Number(r.families) })),
    perFamily,
  };
}
