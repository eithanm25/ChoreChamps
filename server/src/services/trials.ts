import { createHash } from 'crypto';
import type { EntityManager } from 'typeorm';
import { AppDataSource } from '../data-source';
import { Family } from '../entities/Family';
import { TrialClaim } from '../entities/TrialClaim';
import { User } from '../entities/User';
import { trackEvent } from './analytics';
import { plansEnforced, TRIAL_DAYS } from './plans';

/**
 * Free trials: every new family gets TRIAL_DAYS of Premium features, once per
 * parent. "Once" is checked by the founding parent's normalized email
 * (TrialClaim) — which also covers Google sign-in (same email), deleting the
 * account and signing up again, and parents who were co-parents in another
 * family's trial. No phone number, no device fingerprinting.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Domains where dots in the local part don't matter. */
const DOTLESS_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

/** "John.Doe+kids@Gmail.com" -> "johndoe@gmail.com"; other providers keep dots but lose "+tags". */
export function normalizeEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0) return trimmed;
  let local = trimmed.slice(0, at);
  let domain = trimmed.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  local = local.split('+')[0];
  if (DOTLESS_DOMAINS.has(domain)) local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

export function emailHash(email: string): string {
  return createHash('sha256').update(normalizeEmail(email), 'utf8').digest('hex');
}

/** True if this email (in any spelling normalizeEmail() folds together) was already part of a trial. */
export async function hadTrialBefore(email: string): Promise<boolean> {
  const count = await AppDataSource.getRepository(TrialClaim).count({ where: { emailHash: emailHash(email) } });
  return count > 0;
}

async function addClaim(manager: EntityManager, familyId: string, email: string): Promise<void> {
  const hash = emailHash(email);
  const exists = await manager.count(TrialClaim, { where: { emailHash: hash, familyId } });
  if (!exists) {
    await manager.insert(TrialClaim, { emailHash: hash, familyId });
  }
}

/**
 * Starts a trial for `family` (founded by `founder`) and records the trial
 * claim. With plans not enforced yet, does nothing — existing families get
 * their trial at launch (scripts/launchPlans.ts). Returns whether a trial
 * was granted.
 */
export async function startTrialForNewFamily(
  family: Family,
  founder: User,
  options: { days?: number; source?: 'signup' | 'referral' } = {},
): Promise<boolean> {
  if (!plansEnforced(family.id)) return false;

  const source = options.source ?? 'signup';
  if (founder.email && (await hadTrialBefore(founder.email))) {
    trackEvent('trial_denied', { familyId: family.id, userId: founder.id, plan: 'free', props: { reason: 'email_had_trial' } });
    return false;
  }

  const now = new Date();
  const endsAt = new Date(now.getTime() + (options.days ?? TRIAL_DAYS) * DAY_MS);
  await AppDataSource.transaction(async (manager) => {
    await manager.update(Family, { id: family.id }, { trialStartedAt: now, trialEndsAt: endsAt, trialSource: source });
    if (founder.email) {
      await addClaim(manager, family.id, founder.email);
    }
  });
  family.trialStartedAt = now;
  family.trialEndsAt = endsAt;
  family.trialSource = source;

  trackEvent('trial_started', {
    familyId: family.id,
    userId: founder.id,
    plan: 'trial',
    props: { source, days: options.days ?? TRIAL_DAYS },
  });
  return true;
}

/**
 * A parent joined a family that has (or had) a trial — they've now been part
 * of a trial, so a family they found later won't get another one.
 */
export async function recordTrialMembership(family: Pick<Family, 'id' | 'trialStartedAt'>, parent: Pick<User, 'email'>): Promise<void> {
  if (!family.trialStartedAt || !parent.email) return;
  try {
    await AppDataSource.transaction((manager) => addClaim(manager, family.id, parent.email as string));
  } catch (err) {
    // Not worth failing a join over — worst case this parent could get one more trial later.
    console.error('[trials] failed to record trial membership:', err instanceof Error ? err.message : err);
  }
}

/** Used by scripts/launchPlans.ts: gives a family without a trial its launch trial and records claims for its parents. */
export async function startLaunchTrial(familyId: string, parentEmails: string[], now = new Date()): Promise<boolean> {
  const endsAt = new Date(now.getTime() + TRIAL_DAYS * DAY_MS);
  return AppDataSource.transaction(async (manager) => {
    const result = await manager
      .createQueryBuilder()
      .update(Family)
      .set({ trialStartedAt: now, trialEndsAt: endsAt, trialSource: 'launch' })
      .where('id = :id AND "trialStartedAt" IS NULL', { id: familyId })
      .execute();
    if (!result.affected) return false;
    for (const email of parentEmails) {
      await addClaim(manager, familyId, email);
    }
    return true;
  });
}
