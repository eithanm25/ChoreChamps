/**
 * Launches Free / trial / Premium plans: gives every existing family that
 * never had a trial its 14-day launch trial (and records its parents' trial
 * claims), then prints what to do next.
 *
 *   npx tsx --env-file=.env scripts/launchPlans.ts            (dry run: counts only)
 *   npx tsx --env-file=.env scripts/launchPlans.ts --confirm  (grants the trials)
 *
 * Run it right before setting PLANS_ENFORCED=true on the server: the trial
 * days start counting now, but only take effect once plans are enforced.
 * Safe to run twice — families that already have a trial are skipped.
 */
import { AppDataSource } from '../src/data-source';
import { Family } from '../src/entities/Family';
import { User, UserRole } from '../src/entities/User';
import { trackEvent } from '../src/services/analytics';
import { startLaunchTrial } from '../src/services/trials';
import { TRIAL_DAYS } from '../src/services/plans';

async function main(): Promise<void> {
  const confirm = process.argv.includes('--confirm');
  await AppDataSource.initialize();

  const families = await AppDataSource.getRepository(Family)
    .createQueryBuilder('family')
    .where('family."trialStartedAt" IS NULL')
    .getMany();
  console.log(`${families.length} families without a trial.`);

  if (!confirm) {
    console.log('Dry run — nothing changed. Re-run with --confirm to grant the launch trials.');
    await AppDataSource.destroy();
    return;
  }

  const userRepo = AppDataSource.getRepository(User);
  const now = new Date();
  let granted = 0;
  for (const family of families) {
    const parents = await userRepo.find({ where: { family: { id: family.id }, role: UserRole.PARENT } });
    const emails = parents.map((p) => p.email).filter((e): e is string => !!e);
    if (await startLaunchTrial(family.id, emails, now)) {
      granted++;
      trackEvent('trial_started', { familyId: family.id, plan: 'trial', props: { source: 'launch', days: TRIAL_DAYS } });
    }
  }
  // trackEvent writes in the background — give the inserts a moment before closing the connection.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  console.log(`Granted ${granted} launch trials (${TRIAL_DAYS} days from now).`);
  console.log('Next: set PLANS_ENFORCED=true on the server (Render env) so the plans take effect.');
  await AppDataSource.destroy();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
