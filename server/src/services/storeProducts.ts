import { IsNull, Not } from 'typeorm';
import { AppDataSource } from '../data-source';
import { Reward, RewardStatus } from '../entities/Reward';
import {
  AliExpressError,
  generateAffiliateLink,
  getProducts,
  isNoAffiliateFamily,
  plainProductUrl,
} from './aliexpress';
import { runInBackground } from './backgroundJobs';

/** Product snapshots older than this are refreshed from the store when the family's rewards are next loaded. */
const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Tracking links stop tracking after 6 months without clicks or 1 year in
 * total (AFF 5.4); regenerate well before either can happen.
 */
const AFFILIATE_LINK_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const refreshingFamilies = new Set<string>();

/**
 * Refreshes the saved title/image/price of the family's store rewards whose
 * snapshot is older than a day, in the background. A product the store no
 * longer returns keeps its last snapshot (the reward still shows its name
 * and photo). Fire-and-forget; at most one refresh per family at a time.
 */
export function refreshStaleProductSnapshots(familyId: string, rewards: Reward[]): void {
  const cutoff = Date.now() - SNAPSHOT_MAX_AGE_MS;
  const stale = rewards.filter(
    (r) =>
      r.productId &&
      (r.status === RewardStatus.ACTIVE || r.status === RewardStatus.COMPLETED) &&
      (!r.productSyncedAt || r.productSyncedAt.getTime() < cutoff),
  );
  if (stale.length === 0 || refreshingFamilies.has(familyId)) {
    return;
  }

  refreshingFamilies.add(familyId);
  runInBackground(`product snapshots for family ${familyId}`, async () => {
    try {
      const products = await getProducts(stale.map((r) => r.productId as string));
      const repo = AppDataSource.getRepository(Reward);
      const now = new Date();
      for (const reward of stale) {
        const product = products.get(reward.productId as string);
        await repo.update(
          { id: reward.id },
          product
            ? {
                productTitle: product.title,
                imageUrl: product.imageUrl,
                productPrice: product.price,
                productCurrency: product.currency,
                productSyncedAt: now,
              }
            : // Not returned (sold out / removed): keep the old snapshot, retry tomorrow.
              { productSyncedAt: now },
        );
      }
    } finally {
      refreshingFamilies.delete(familyId);
    }
  });
}

export type PurchaseLinkOutcome = { ok: true; url: string } | { ok: false; status: number; error: string };

/**
 * The link a parent follows to buy a reward's product. Families in
 * NO_AFFILIATE_FAMILY_IDS get the plain product page; everyone else gets our
 * tracking link, reused while fresh and regenerated otherwise. Rewards made
 * before the real store return their saved link as-is.
 */
export async function getPurchaseLink(rewardId: string, familyId: string): Promise<PurchaseLinkOutcome> {
  const repo = AppDataSource.getRepository(Reward);
  const reward = await repo.findOne({ where: { id: rewardId, familyId } });
  if (!reward) {
    return { ok: false, status: 404, error: 'התגמול לא נמצא' };
  }
  const outcome = await resolvePurchaseLink(reward);
  if (outcome.ok) {
    // The parent pressed buy — no "still waiting to be ordered" reminder needed (services/rewardAlerts.ts).
    await repo.update({ id: reward.id }, { purchaseLinkOpenedAt: new Date() });
  }
  return outcome;
}

async function resolvePurchaseLink(reward: Reward): Promise<PurchaseLinkOutcome> {
  const repo = AppDataSource.getRepository(Reward);
  const familyId = reward.familyId;

  if (!reward.productId) {
    return reward.affiliateUrl
      ? { ok: true, url: reward.affiliateUrl }
      : { ok: false, status: 400, error: 'לתגמול הזה אין קישור לרכישה' };
  }

  if (isNoAffiliateFamily(familyId)) {
    return { ok: true, url: plainProductUrl(reward.productId) };
  }

  const isFresh =
    reward.affiliateUrl &&
    reward.affiliateUrlCreatedAt &&
    Date.now() - reward.affiliateUrlCreatedAt.getTime() < AFFILIATE_LINK_MAX_AGE_MS;
  if (isFresh) {
    return { ok: true, url: reward.affiliateUrl as string };
  }

  try {
    const url = await generateAffiliateLink(reward.productId);
    await repo.update({ id: reward.id }, { affiliateUrl: url, affiliateUrlCreatedAt: new Date() });
    return { ok: true, url };
  } catch (err) {
    console.error('[storeProducts] link generation failed:', err instanceof AliExpressError ? err.message : err);
    return { ok: false, status: 502, error: 'לא הצלחנו להכין את הקישור לרכישה כרגע. נסו שוב בעוד רגע.' };
  }
}

/**
 * Deletes every piece of data that came from the product store — product IDs,
 * titles, prices, images and tracking links — from all rewards, keeping the
 * rewards themselves (with the parent's own name and description). For
 * AliExpress's delete-on-request / delete-on-termination terms
 * (API 13.2.2(c)); run via scripts/purgeStoreData.ts.
 */
export async function purgeStoreData(): Promise<number> {
  const result = await AppDataSource.getRepository(Reward).update(
    { productId: Not(IsNull()) },
    {
      productId: null,
      productTitle: null,
      productPrice: null,
      productCurrency: null,
      productSyncedAt: null,
      productBasePrice: null,
      priceAlertPrice: null,
      imageUrl: null,
      affiliateUrl: null,
      affiliateUrlCreatedAt: null,
    },
  );
  return result.affected ?? 0;
}
