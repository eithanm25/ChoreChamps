import { AppDataSource } from '../data-source';
import { Family, SubscriptionTier } from '../entities/Family';
import { MAX_PDF_PAGES } from './directUploads';
import { MAX_EXECUTION_PHOTOS_BY_TIER, MAX_REFERENCE_PHOTOS_BY_TIER } from '../utils/subscriptionLimits';

/**
 * The one place that decides what a family may do — every plan check in the
 * app goes through entitlementsFor().
 *
 *   FREE     no recurring tasks, no deadlines/penalties; 5 AI checks for the
 *            family's lifetime; 1 PDF upload (max 3 pages) for its lifetime.
 *   TRIAL    14 days (30 via referral) of everything Premium has, except AI:
 *            25 checks for the whole trial. Separate from the 5 free checks,
 *            which are still there after the trial.
 *   PREMIUM  everything; AI unlimited (the existing anti-abuse ceilings and
 *            PDF page limits still apply).
 *
 * PLANS_ENFORCED (env, default off) is the launch switch. While off, every
 * family keeps the rules from before plans existed (recurring tasks and
 * deadlines for everyone, 5 lifetime AI checks and no PDFs on Free) and no
 * trials are granted — so this code can ship before the upgrade screens. See
 * scripts/launchPlans.ts for turning it on.
 *
 * PLANS_ENFORCED_FAMILY_IDS (env, comma-separated family ids) turns the rules
 * on for just those families while the global switch is off — for testing on
 * production, or a soft launch.
 */

export type Plan = 'free' | 'trial' | 'premium';

export const FREE_AI_CHECKS = 5;
export const TRIAL_AI_CHECKS = 25;
export const FREE_PDF_UPLOADS = 1;
export const FREE_PDF_MAX_PAGES = 3;
export const TRIAL_DAYS = 14;
export const REFERRAL_TRIAL_DAYS = 30;

function listedTestFamily(familyId: string): boolean {
  return (process.env.PLANS_ENFORCED_FAMILY_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .includes(familyId);
}

/** Whether plan rules apply — everywhere, or (with familyId) for that family. */
export function plansEnforced(familyId?: string): boolean {
  if (process.env.PLANS_ENFORCED === 'true') return true;
  return !!familyId && listedTestFamily(familyId);
}

/**
 * A family explicitly listed in PLANS_ENFORCED_FAMILY_IDS — the only families
 * the admin test tool may change (never decided by the global switch).
 */
export function isPlanTestFamily(familyId: string): boolean {
  return listedTestFamily(familyId);
}

type PlanFields = Pick<Family, 'id' | 'tier' | 'trialEndsAt' | 'freeAiUsed' | 'trialAiUsed' | 'freePdfUsed'>;

export function currentPlan(family: Pick<Family, 'id' | 'tier' | 'trialEndsAt'>, now = new Date()): Plan {
  if (family.tier === SubscriptionTier.PREMIUM) return 'premium';
  if (plansEnforced(family.id) && family.trialEndsAt && family.trialEndsAt.getTime() > now.getTime()) return 'trial';
  return 'free';
}

export interface Entitlements {
  plan: Plan;
  /** End of the trial, while in it. */
  trialEndsAt: Date | null;
  recurringTasks: boolean;
  /** Adding a deadline to a task (and its reminders). */
  deadlines: boolean;
  /** Automatic coin penalties when a deadline passes. */
  latePenalties: boolean;
  /** AI checks left; null = unlimited. */
  aiChecksRemaining: number | null;
  pdfUploads: boolean;
  /** Most PDF pages per task/submission. */
  pdfMaxPages: number;
  /** Most files (photos + PDFs) a parent may attach to a task / a child to a submission. */
  maxReferenceFiles: number;
  maxExecutionFiles: number;
}

export function entitlementsFor(family: PlanFields, now = new Date()): Entitlements {
  const plan = currentPlan(family, now);
  // Trial families get Premium's upload limits.
  const uploadTier = plan === 'free' ? SubscriptionTier.FREE : SubscriptionTier.PREMIUM;
  const common = {
    plan,
    trialEndsAt: plan === 'trial' ? family.trialEndsAt : null,
    maxReferenceFiles: MAX_REFERENCE_PHOTOS_BY_TIER[uploadTier],
    maxExecutionFiles: MAX_EXECUTION_PHOTOS_BY_TIER[uploadTier],
  };
  const freeAiLeft = Math.max(0, FREE_AI_CHECKS - family.freeAiUsed);

  if (plan === 'premium') {
    return {
      ...common,
      recurringTasks: true,
      deadlines: true,
      latePenalties: true,
      aiChecksRemaining: null,
      pdfUploads: true,
      pdfMaxPages: MAX_PDF_PAGES,
    };
  }
  if (plan === 'trial') {
    return {
      ...common,
      recurringTasks: true,
      deadlines: true,
      latePenalties: true,
      aiChecksRemaining: Math.max(0, TRIAL_AI_CHECKS - family.trialAiUsed),
      pdfUploads: true,
      pdfMaxPages: MAX_PDF_PAGES,
    };
  }
  if (!plansEnforced(family.id)) {
    // Rules from before plans existed.
    return {
      ...common,
      recurringTasks: true,
      deadlines: true,
      latePenalties: true,
      aiChecksRemaining: freeAiLeft,
      pdfUploads: false,
      pdfMaxPages: 0,
    };
  }
  return {
    ...common,
    recurringTasks: false,
    deadlines: false,
    latePenalties: false,
    aiChecksRemaining: freeAiLeft,
    pdfUploads: family.freePdfUsed < FREE_PDF_UPLOADS,
    pdfMaxPages: FREE_PDF_MAX_PAGES,
  };
}

/** Loads the family and returns its entitlements (null if it no longer exists). */
export async function loadEntitlements(familyId: string): Promise<Entitlements | null> {
  const family = await AppDataSource.getRepository(Family).findOne({ where: { id: familyId } });
  return family ? entitlementsFor(family) : null;
}

// ── AI check reservations ────────────────────────────────────────────────

/** Which allowance an AI check was taken from. 'unlimited' = Premium, nothing counted. */
export type AiCheckBucket = 'free' | 'trial' | 'unlimited';

/**
 * Takes one AI check from the family's allowance BEFORE the (paid) review
 * runs — atomically, so two submissions at the same moment can't both use
 * the last check. Returns the bucket to pass to releaseAiCheck() if the
 * review then fails, or null when no checks are left.
 */
export async function reserveAiCheck(familyId: string): Promise<AiCheckBucket | null> {
  const repo = AppDataSource.getRepository(Family);
  const family = await repo.findOne({ where: { id: familyId } });
  if (!family) return null;

  const plan = currentPlan(family);
  if (plan === 'premium') return 'unlimited';

  const [column, limit] = plan === 'trial' ? (['trialAiUsed', TRIAL_AI_CHECKS] as const) : (['freeAiUsed', FREE_AI_CHECKS] as const);
  const result = await repo
    .createQueryBuilder()
    .update(Family)
    .set({ [column]: () => `"${column}" + 1` })
    .where('id = :id', { id: familyId })
    .andWhere(`"${column}" < :limit`, { limit })
    .execute();
  return result.affected ? plan : null;
}

/** Gives back a reserved check whose review didn't happen (outage, missing key, unusable response). */
export async function releaseAiCheck(familyId: string, bucket: AiCheckBucket): Promise<void> {
  if (bucket === 'unlimited') return;
  const column = bucket === 'trial' ? 'trialAiUsed' : 'freeAiUsed';
  await AppDataSource.getRepository(Family)
    .createQueryBuilder()
    .update(Family)
    .set({ [column]: () => `GREATEST("${column}" - 1, 0)` })
    .where('id = :id', { id: familyId })
    .execute();
}

// ── Free-plan PDF reservations ───────────────────────────────────────────

/**
 * On the Free plan (with plans enforced), takes the family's one lifetime PDF
 * upload. Returns false when it's already used. Other plans: always true,
 * nothing counted. Pair with releasePdfUpload() if the upload then fails.
 */
export async function reservePdfUpload(familyId: string, plan: Plan): Promise<boolean> {
  if (plan !== 'free') return true;
  const result = await AppDataSource.getRepository(Family)
    .createQueryBuilder()
    .update(Family)
    .set({ freePdfUsed: () => '"freePdfUsed" + 1' })
    .where('id = :id AND "freePdfUsed" < :limit', { id: familyId, limit: FREE_PDF_UPLOADS })
    .execute();
  return !!result.affected;
}

export async function releasePdfUpload(familyId: string, plan: Plan): Promise<void> {
  if (plan !== 'free') return;
  await AppDataSource.getRepository(Family)
    .createQueryBuilder()
    .update(Family)
    .set({ freePdfUsed: () => 'GREATEST("freePdfUsed" - 1, 0)' })
    .where('id = :id', { id: familyId })
    .execute();
}
