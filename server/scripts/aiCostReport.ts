/**
 * AI cost per family for one month, from the ai_usage table:
 * total, median family, top 10% (90th percentile), and the most expensive
 * families — broken down by plan and by purpose.
 *
 *   npx tsx --env-file=.env scripts/aiCostReport.ts            (this month)
 *   npx tsx --env-file=.env scripts/aiCostReport.ts 2026-12    (a given month)
 *
 * Read-only.
 */
import { AppDataSource } from '../src/data-source';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

const usd = (n: number) => `$${n.toFixed(4)}`;

async function main(): Promise<void> {
  const arg = process.argv[2];
  const now = new Date();
  const [year, month] = arg && /^\d{4}-\d{2}$/.test(arg) ? arg.split('-').map(Number) : [now.getFullYear(), now.getMonth() + 1];
  const from = new Date(year, month - 1, 1);
  const to = new Date(year, month, 1);

  await AppDataSource.initialize();

  const perFamily: Array<{ familyId: string | null; familyName: string | null; cost: string; calls: string; plans: string }> =
    await AppDataSource.query(
      `SELECT u."familyId", f."familyName", SUM(u."costUsd") AS cost, COUNT(*) AS calls,
              STRING_AGG(DISTINCT u.plan, ',') AS plans
         FROM ai_usage u LEFT JOIN families f ON f.id = u."familyId"
        WHERE u."createdAt" >= $1 AND u."createdAt" < $2
        GROUP BY u."familyId", f."familyName"
        ORDER BY cost DESC`,
      [from, to],
    );

  const byPurpose: Array<{ purpose: string; cost: string; calls: string; failed: string }> = await AppDataSource.query(
    `SELECT purpose, SUM("costUsd") AS cost, COUNT(*) AS calls, COUNT(*) FILTER (WHERE NOT succeeded) AS failed
       FROM ai_usage WHERE "createdAt" >= $1 AND "createdAt" < $2 GROUP BY purpose`,
    [from, to],
  );
  const byPlan: Array<{ plan: string | null; cost: string; families: string }> = await AppDataSource.query(
    `SELECT plan, SUM("costUsd") AS cost, COUNT(DISTINCT "familyId") AS families
       FROM ai_usage WHERE "createdAt" >= $1 AND "createdAt" < $2 GROUP BY plan`,
    [from, to],
  );

  const label = `${year}-${String(month).padStart(2, '0')}`;
  const costs = perFamily.filter((r) => r.familyId).map((r) => Number(r.cost)).sort((a, b) => a - b);
  const total = perFamily.reduce((sum, r) => sum + Number(r.cost), 0);

  console.log(`AI cost report — ${label}`);
  console.log(`  total: ${usd(total)} across ${costs.length} families`);
  console.log(`  median family: ${usd(percentile(costs, 0.5))}`);
  console.log(`  top 10% (90th percentile): ${usd(percentile(costs, 0.9))}`);
  console.log(`  most expensive family: ${usd(costs[costs.length - 1] ?? 0)}`);
  console.log('\nBy purpose:');
  for (const r of byPurpose) console.log(`  ${r.purpose}: ${usd(Number(r.cost))} (${r.calls} calls, ${r.failed} failed)`);
  console.log('\nBy plan:');
  for (const r of byPlan) console.log(`  ${r.plan ?? '(none)'}: ${usd(Number(r.cost))} across ${r.families} families`);
  console.log('\nMost expensive families:');
  for (const r of perFamily.slice(0, 10)) {
    console.log(`  ${usd(Number(r.cost)).padStart(10)}  ${r.calls.padStart(4)} calls  [${r.plans}]  ${r.familyName ?? r.familyId ?? '(no family)'}`);
  }
  await AppDataSource.destroy();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
