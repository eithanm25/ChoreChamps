/**
 * AI cost per family for one month, from the ai_usage table: total, median
 * family, top 10% (90th percentile), and the most expensive families —
 * broken down by plan and by purpose. Same numbers as the admin dashboard's
 * AI costs section (services/aiCostReport.ts).
 *
 *   npx tsx --env-file=.env scripts/aiCostReport.ts            (this month)
 *   npx tsx --env-file=.env scripts/aiCostReport.ts 2026-12    (a given month)
 *
 * Read-only.
 */
import { AppDataSource } from '../src/data-source';
import { buildAiCostReport } from '../src/services/aiCostReport';

const usd = (n: number) => `$${n.toFixed(4)}`;

async function main(): Promise<void> {
  await AppDataSource.initialize();
  const r = await buildAiCostReport(process.argv[2]);

  console.log(`AI cost report — ${r.month}`);
  console.log(`  total: ${usd(r.totalUsd)} in ${r.calls} calls across ${r.families} families`);
  console.log(`  median family: ${usd(r.medianFamilyUsd)}`);
  console.log(`  top 10% (90th percentile): ${usd(r.p90FamilyUsd)}`);
  console.log(`  most expensive family: ${usd(r.maxFamilyUsd)}`);
  console.log('\nBy purpose:');
  for (const p of r.byPurpose) console.log(`  ${p.purpose}: ${usd(p.usd)} (${p.calls} calls, ${p.failed} failed)`);
  console.log('\nBy plan:');
  for (const p of r.byPlan) console.log(`  ${p.plan ?? '(none)'}: ${usd(p.usd)} across ${p.families} families`);
  console.log('\nMost expensive families:');
  for (const f of r.perFamily.slice(0, 10)) {
    console.log(`  ${usd(f.usd).padStart(10)}  ${String(f.calls).padStart(4)} calls  [${f.plans.join(',')}]  ${f.familyId ?? '(no family)'}  ${f.parentEmails.join(', ')}`);
  }
  await AppDataSource.destroy();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
