import { IsNull, LessThan, Not } from 'typeorm';
import { AppDataSource } from '../data-source';
import { Family, SubscriptionTier } from '../entities/Family';
import { trackEvent } from './analytics';
import { notifyTrialEnding } from './oneSignal';
import { plansEnforced } from './plans';

/**
 * Trial notices, run hourly from index.ts:
 *
 *  - Day-10 push ("5 days left", counting today) and day-13 push ("ends
 *    tomorrow") of a 14-day trial — measured from the end, so a 30-day
 *    referral trial gets them in its last 5 and 2 days too — to the parents,
 *    push only, no email; the in-app banner is on the client (ParentDashboard). Skipped for families that already
 *    upgraded. Sent only between 09:00 and 21:00 Israel time; if the day-10
 *    one was missed, only the day-13 one goes out.
 *  - trial_ended event once the trial is over (props.converted: upgraded
 *    before it ended).
 *
 * Only for families the plan rules apply to (plansEnforced). Each step is
 * claimed with a compare-and-set on trialNoticeStage, so a notice is sent at
 * most once even if two server instances run this at the same time.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days left, counting today (ceil): 5 on day 10 of 14, 2 on day 13. */
export const FIRST_NOTICE_DAYS_LEFT = 5;
export const LAST_NOTICE_DAYS_LEFT = 2;

const STAGE_FIRST_SENT = 1;
const STAGE_LAST_SENT = 2;
const STAGE_ENDED = 3;

const SEND_FROM_HOUR = 9;
const SEND_UNTIL_HOUR = 21;

function israelHour(now: Date): number {
  return Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', hour: 'numeric', hourCycle: 'h23' }).format(now),
  );
}

export type TrialNotice = { stage: typeof STAGE_FIRST_SENT | typeof STAGE_LAST_SENT; daysLeft: number } | { stage: typeof STAGE_ENDED };

/** What (if anything) is due for this family now. Pure — exported for tests. */
export function dueTrialNotice(
  family: Pick<Family, 'tier' | 'trialEndsAt' | 'trialNoticeStage'>,
  now: Date,
  canPush: boolean,
): TrialNotice | null {
  if (!family.trialEndsAt || family.trialNoticeStage >= STAGE_ENDED) return null;
  const msLeft = family.trialEndsAt.getTime() - now.getTime();
  if (msLeft <= 0) return { stage: STAGE_ENDED };
  if (!canPush || family.tier === SubscriptionTier.PREMIUM) return null;

  const daysLeft = Math.ceil(msLeft / DAY_MS);
  if (daysLeft <= LAST_NOTICE_DAYS_LEFT && family.trialNoticeStage < STAGE_LAST_SENT) {
    return { stage: STAGE_LAST_SENT, daysLeft };
  }
  if (daysLeft <= FIRST_NOTICE_DAYS_LEFT && family.trialNoticeStage < STAGE_FIRST_SENT) {
    return { stage: STAGE_FIRST_SENT, daysLeft };
  }
  return null;
}

function canPushAt(now: Date): boolean {
  const hour = israelHour(now);
  return hour >= SEND_FROM_HOUR && hour < SEND_UNTIL_HOUR;
}

/** Sends/records whatever is due for one family. Returns what was done. */
async function handleFamily(family: Family, now: Date, canPush: boolean): Promise<TrialNotice | null> {
  if (!plansEnforced(family.id)) return null;
  const notice = dueTrialNotice(family, now, canPush);
  if (!notice) return null;

  const claim = await AppDataSource.getRepository(Family)
    .createQueryBuilder()
    .update(Family)
    .set({ trialNoticeStage: notice.stage })
    .where('id = :id AND "trialNoticeStage" < :stage', { id: family.id, stage: notice.stage })
    .execute();
  if (!claim.affected) return null;

  if (notice.stage === STAGE_ENDED) {
    const converted = family.tier === SubscriptionTier.PREMIUM;
    trackEvent('trial_ended', {
      familyId: family.id,
      plan: converted ? 'premium' : 'free',
      props: { converted, source: family.trialSource ?? 'unknown' },
    });
  } else {
    notifyTrialEnding(family.id, notice.daysLeft);
  }
  return notice;
}

let running = false;

export async function checkTrialLifecycle(now = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const families = await AppDataSource.getRepository(Family).find({
      where: { trialEndsAt: Not(IsNull()), trialNoticeStage: LessThan(STAGE_ENDED) },
    });
    const canPush = canPushAt(now);
    for (const family of families) {
      await handleFamily(family, now, canPush);
    }
  } finally {
    running = false;
  }
}

/**
 * The same check for one family, right now (the admin test tool uses it so
 * a test family's push / trial_ended happens without waiting for the hourly run).
 */
export async function checkTrialNoticeForFamily(
  familyId: string,
  now = new Date(),
): Promise<{ notice: TrialNotice | null; quietHours: boolean }> {
  const family = await AppDataSource.getRepository(Family).findOne({ where: { id: familyId } });
  const canPush = canPushAt(now);
  return { notice: family ? await handleFamily(family, now, canPush) : null, quietHours: !canPush };
}
