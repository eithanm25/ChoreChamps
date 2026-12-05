import { IsNull, LessThan, Not } from 'typeorm';
import { AppDataSource } from '../data-source';
import { Family, SubscriptionTier } from '../entities/Family';
import { trackEvent } from './analytics';
import { notifyTrialEnding } from './oneSignal';
import { plansEnforced } from './plans';

/**
 * Trial notices, run hourly from index.ts:
 *
 *  - "4 days left" push (day 10 of a 14-day trial) and "ends tomorrow" push
 *    (day 13) to the parents — push only, no email; the in-app banner is on
 *    the client (ParentDashboard). Skipped for families that already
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
export const FIRST_NOTICE_DAYS_LEFT = 4;
export const LAST_NOTICE_DAYS_LEFT = 1;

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

let running = false;

export async function checkTrialLifecycle(now = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const repo = AppDataSource.getRepository(Family);
    const families = await repo.find({
      where: { trialEndsAt: Not(IsNull()), trialNoticeStage: LessThan(STAGE_ENDED) },
    });
    const hour = israelHour(now);
    const canPush = hour >= SEND_FROM_HOUR && hour < SEND_UNTIL_HOUR;

    for (const family of families) {
      if (!plansEnforced(family.id)) continue;
      const notice = dueTrialNotice(family, now, canPush);
      if (!notice) continue;

      const claim = await repo
        .createQueryBuilder()
        .update(Family)
        .set({ trialNoticeStage: notice.stage })
        .where('id = :id AND "trialNoticeStage" < :stage', { id: family.id, stage: notice.stage })
        .execute();
      if (!claim.affected) continue;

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
    }
  } finally {
    running = false;
  }
}
