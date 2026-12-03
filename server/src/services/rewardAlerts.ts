import { Brackets, In, IsNull, Not } from 'typeorm';
import { AppDataSource } from '../data-source';
import { Reward, RewardCategory, RewardStatus } from '../entities/Reward';
import { AliExpressError, getProducts, isAffiliateStoreEnabled } from './aliexpress';
import { notifyPriceDrops, notifyStoreRewardWaiting, type PriceDrop } from './oneSignal';

/**
 * Background alerts to parents about store-product rewards, run hourly from
 * index.ts (a parent who isn't looking at the app can't be reached lazily):
 *
 *  1. Purchase reminder — the children bought a store product with their
 *     coins, but 3 days later no parent has pressed buy. Sent once per reward.
 *     (The purchase itself is announced immediately by notifyStoreRewardBought.)
 *
 *  2. Price drop — only for products the family itself chose, that someone is
 *     still waiting for: rewards still being saved for (active) or bought with
 *     coins but not yet ordered (completed). Never for delivered or cancelled
 *     rewards. Alerts only on a real drop (>= 10% AND >= 5 from the price when
 *     the reward was created), at most once a week per reward and only if
 *     cheaper than the last alert, and at most one notification per family a
 *     day (several drops are combined).
 *
 * Notifications go out only between 09:00 and 21:00 Israel time. Parents
 * only — children never see prices.
 */

const REMINDER_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
/** Don't remind about purchases older than this (they were probably handled outside the app). */
const REMINDER_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

const MIN_DROP_FRACTION = 0.1;
const MIN_DROP_AMOUNT = 5;
const REWARD_ALERT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const FAMILY_ALERT_GAP_MS = 24 * 60 * 60 * 1000;

/** Prices older than this are refreshed from the store before checking for drops. */
const PRICE_MAX_AGE_MS = 20 * 60 * 60 * 1000;
/** Most products refreshed per run (each 20 = one store API call). */
const MAX_REFRESH_PER_RUN = 400;

const SEND_FROM_HOUR = 9;
const SEND_UNTIL_HOUR = 21;

function israelHour(now: Date): number {
  return Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', hour: 'numeric', hourCycle: 'h23' }).format(now),
  );
}

let running = false;

export async function checkRewardAlerts(): Promise<void> {
  const hour = israelHour(new Date());
  if (running || hour < SEND_FROM_HOUR || hour >= SEND_UNTIL_HOUR) {
    return;
  }
  running = true;
  try {
    await sendPurchaseReminders();
    if (isAffiliateStoreEnabled()) {
      await sendPriceDropAlerts();
    }
  } finally {
    running = false;
  }
}

// ── 1. Purchase reminders ────────────────────────────────────────────────

/** Store rewards bought with coins 3–14 days ago that no parent has pressed buy for, and not yet reminded. */
export async function findDueReminders(now = Date.now()): Promise<Reward[]> {
  return AppDataSource.getRepository(Reward)
    .createQueryBuilder('reward')
    .leftJoinAndSelect('reward.targetChild', 'targetChild')
    .where('reward.status = :completed', { completed: RewardStatus.COMPLETED })
    .andWhere('reward.category = :marketplace', { marketplace: RewardCategory.MARKETPLACE })
    .andWhere('(reward."productId" IS NOT NULL OR reward."affiliateUrl" IS NOT NULL)')
    .andWhere('reward."purchaseReminderSentAt" IS NULL')
    .andWhere('reward."completedAt" BETWEEN :oldest AND :newest', {
      oldest: new Date(now - REMINDER_MAX_AGE_MS),
      newest: new Date(now - REMINDER_AFTER_MS),
    })
    // No parent pressed buy since the children bought it.
    .andWhere(
      new Brackets((qb) =>
        qb
          .where('reward."purchaseLinkOpenedAt" IS NULL')
          .orWhere('reward."purchaseLinkOpenedAt" < reward."completedAt"'),
      ),
    )
    .getMany();
}

async function sendPurchaseReminders(): Promise<void> {
  const repo = AppDataSource.getRepository(Reward);
  for (const reward of await findDueReminders()) {
    // Claim first, so a reminder is never sent twice.
    const claim = await repo
      .createQueryBuilder()
      .update(Reward)
      .set({ purchaseReminderSentAt: () => 'now()' })
      .where('id = :id AND "purchaseReminderSentAt" IS NULL', { id: reward.id })
      .execute();
    if (claim.affected) {
      notifyStoreRewardWaiting(reward.familyId, reward.id, reward.title, reward.targetChild?.name ?? 'המשפחה');
    }
  }
}

// ── 2. Price drops ───────────────────────────────────────────────────────

function formatPrice(price: number, currency: string | null): string {
  const amount = price.toFixed(2).replace(/\.00$/, '');
  return !currency || currency === 'ILS' ? `₪${amount}` : `${amount} ${currency}`;
}

/** Updates the saved price/title/photo of rewards whose snapshot is stale, in the DB and on the given objects. */
async function refreshPrices(rewards: Reward[]): Promise<void> {
  const cutoff = Date.now() - PRICE_MAX_AGE_MS;
  const stale = rewards
    .filter((r) => !r.productSyncedAt || r.productSyncedAt.getTime() < cutoff)
    .slice(0, MAX_REFRESH_PER_RUN);
  if (stale.length === 0) return;

  let products;
  try {
    products = await getProducts(stale.map((r) => r.productId as string));
  } catch (err) {
    console.error('[rewardAlerts] price refresh failed:', err instanceof AliExpressError ? err.message : err);
    return;
  }

  const repo = AppDataSource.getRepository(Reward);
  const now = new Date();
  for (const reward of stale) {
    const product = products.get(reward.productId as string);
    if (product) {
      const fresh = {
        productTitle: product.title,
        imageUrl: product.imageUrl,
        productPrice: product.price,
        productCurrency: product.currency,
        productSyncedAt: now,
      };
      await repo.update({ id: reward.id }, fresh);
      Object.assign(reward, fresh);
    } else {
      // Not returned (sold out / removed): keep the old snapshot, retry tomorrow.
      await repo.update({ id: reward.id }, { productSyncedAt: now });
      reward.productSyncedAt = now;
    }
  }
}

/** The price drop to report for this reward, or null if it doesn't qualify. */
export function qualifyingDrop(reward: Reward, now: number): PriceDrop | null {
  const base = Number(reward.productBasePrice);
  const current = Number(reward.productPrice);
  if (!Number.isFinite(base) || !Number.isFinite(current) || base <= 0 || current <= 0) return null;

  const bigEnough = current <= base * (1 - MIN_DROP_FRACTION) && base - current >= MIN_DROP_AMOUNT;
  if (!bigEnough) return null;

  if (reward.priceAlertSentAt) {
    if (now - reward.priceAlertSentAt.getTime() < REWARD_ALERT_COOLDOWN_MS) return null;
    const lastAlerted = Number(reward.priceAlertPrice);
    if (Number.isFinite(lastAlerted) && current >= lastAlerted) return null; // not cheaper than last time
  }

  return {
    rewardId: reward.id,
    rewardTitle: reward.title,
    oldPrice: formatPrice(base, reward.productCurrency),
    newPrice: formatPrice(current, reward.productCurrency),
    alreadyBought: reward.status === RewardStatus.COMPLETED,
  };
}

async function sendPriceDropAlerts(): Promise<void> {
  const repo = AppDataSource.getRepository(Reward);
  const rewards = await repo.find({
    where: {
      category: RewardCategory.MARKETPLACE,
      status: In([RewardStatus.ACTIVE, RewardStatus.COMPLETED]),
      productId: Not(IsNull()),
      productBasePrice: Not(IsNull()),
    },
  });
  if (rewards.length === 0) return;

  await refreshPrices(rewards);

  const now = Date.now();
  const byFamily = new Map<string, Reward[]>();
  for (const reward of rewards) {
    const list = byFamily.get(reward.familyId) ?? [];
    list.push(reward);
    byFamily.set(reward.familyId, list);
  }

  for (const [familyId, familyRewards] of byFamily) {
    const alertedToday = familyRewards.some(
      (r) => r.priceAlertSentAt && now - r.priceAlertSentAt.getTime() < FAMILY_ALERT_GAP_MS,
    );
    if (alertedToday) continue;

    // Rewards already bought with coins first — those are the ones to order now.
    const candidates = familyRewards
      .map((reward) => ({ reward, drop: qualifyingDrop(reward, now) }))
      .filter((c): c is { reward: Reward; drop: PriceDrop } => c.drop !== null)
      .sort((a, b) => Number(b.drop.alreadyBought) - Number(a.drop.alreadyBought));

    const claimed: PriceDrop[] = [];
    for (const { reward, drop } of candidates) {
      const claim = await repo
        .createQueryBuilder()
        .update(Reward)
        .set({ priceAlertPrice: reward.productPrice, priceAlertSentAt: () => 'now()' })
        .where('id = :id', { id: reward.id })
        .andWhere('("priceAlertSentAt" IS NULL OR "priceAlertSentAt" < :cooldownCutoff)', {
          cooldownCutoff: new Date(now - REWARD_ALERT_COOLDOWN_MS),
        })
        .execute();
      if (claim.affected) claimed.push(drop);
    }
    notifyPriceDrops(familyId, claimed);
  }
}
