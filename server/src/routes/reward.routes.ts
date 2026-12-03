import { Router, Response } from 'express';
import { RewardCategory, RewardType } from '../entities/Reward';
import { AuthenticatedRequest, requireAuth, requireParent, requireChild } from '../middleware/auth';
import { createReward, getRewardCatalog, contributeToReward, fulfillReward, archiveReward } from '../services/rewardStore';
import { toRewardDto } from '../utils/rewardSerializers';
import {
  notifyRewardFulfilled,
  notifyRewardPurchased,
  notifySharedRewardContribution,
  notifyStoreRewardBought,
} from '../services/oneSignal';
import { broadcastFamilyUpdate } from '../services/realtime';
import { refreshStaleProductSnapshots } from '../services/storeProducts';

const router = Router();

type RewardHandler = (req: AuthenticatedRequest, res: Response) => Promise<void>;

/**
 * Express 4 doesn't catch errors thrown by async handlers — an unexpected
 * failure (e.g. a database error) would crash the whole server process.
 * Every handler in this file goes through this wrapper instead, which logs
 * the error and answers 500.
 */
function safe(label: string, handler: RewardHandler): RewardHandler {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error(`[rewards/${label}] failed:`, err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'שגיאה בחנות הפרסים. נסו שוב בעוד רגע.' });
      }
    }
  };
}

/**
 * POST /api/rewards
 * Parent adds a reward to the family catalog — household (free) or
 * marketplace (affiliate-tracked product), individual (one child) or
 * collaborative (crowdfunded by the whole family).
 */
router.post('/', requireAuth, requireParent, safe('create', async (req: AuthenticatedRequest, res: Response) => {
  const parent = req.user!;
  if (!parent.family) {
    res.status(400).json({ error: 'עליך להשתייך למשפחה כדי להוסיף תגמולים' });
    return;
  }

  const { title, description, category, type, targetAmount, productId, targetChildId } = req.body as {
    title?: string;
    description?: string;
    category?: string;
    type?: string;
    targetAmount?: unknown;
    productId?: unknown;
    targetChildId?: string;
  };

  if (category !== RewardCategory.HOUSEHOLD && category !== RewardCategory.MARKETPLACE) {
    res.status(400).json({ error: "category must be 'household' or 'marketplace'" });
    return;
  }
  if (type !== RewardType.INDIVIDUAL && type !== RewardType.COLLABORATIVE) {
    res.status(400).json({ error: "type must be 'individual' or 'collaborative'" });
    return;
  }

  const outcome = await createReward({
    family: parent.family,
    createdBy: parent,
    title: title ?? '',
    description: description ?? '',
    category,
    type,
    targetAmount: Number(targetAmount),
    productId: typeof productId === 'string' ? productId : null,
    targetChildId,
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }

  broadcastFamilyUpdate(parent.family.id);
  res.status(201).json({ reward: toRewardDto(outcome.reward, parent.role) });
}));

/**
 * GET /api/rewards
 * The family's live reward catalog. A parent sees everything, for
 * management; a child sees every collaborative reward plus only their own
 * individual ones. Every entry carries its own freshly-computed funding
 * progress (totalContributed / remaining / progressPercent), always derived
 * from the contribution ledger itself rather than a cached counter.
 */
router.get('/', requireAuth, safe('list', async (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;
  if (!user.family) {
    res.status(400).json({ error: 'עליך להשתייך למשפחה כדי לצפות בחנות' });
    return;
  }

  const rewards = await getRewardCatalog(user.family, user);
  res.json({ rewards: rewards.map((reward) => toRewardDto(reward, user.role)) });

  // Keep store product prices/photos current — refreshed after responding.
  refreshStaleProductSnapshots(user.family.id, rewards);
}));

/**
 * POST /api/rewards/:id/contribute
 * A child puts ChoreCoins toward a reward — the full price at once for an
 * individual reward (a "purchase"), or any amount they choose for a
 * collaborative family goal. Flips to 'completed' automatically the instant
 * cumulative contributions reach the target; see rewardStore.contributeToReward
 * for how that stays race-safe under concurrent contributions.
 */
router.post('/:id/contribute', requireAuth, requireChild, safe('contribute', async (req: AuthenticatedRequest, res: Response) => {
  const child = req.user!;
  const rewardId = req.params.id as string;
  const { amount } = req.body as { amount?: unknown };
  const amountNum = Number(amount);

  const outcome = await contributeToReward(rewardId, child, amountNum);
  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }

  if (child.family) {
    if (outcome.rewardType === RewardType.COLLABORATIVE) {
      notifySharedRewardContribution(child.family.id, child.name, amountNum.toFixed(2), outcome.rewardTitle);
      if (outcome.completed && outcome.isStoreProduct) {
        notifyStoreRewardBought(child.family.id, outcome.rewardId, outcome.rewardTitle, 'family-goal');
      }
    } else if (outcome.completed) {
      if (outcome.isStoreProduct) {
        notifyStoreRewardBought(child.family.id, outcome.rewardId, outcome.rewardTitle, { childName: child.name });
      } else {
        notifyRewardPurchased(child.family.id, child.name, outcome.rewardTitle);
      }
    }
    broadcastFamilyUpdate(child.family.id);
  }

  res.status(201).json({
    message: outcome.completed
      ? '🎉 מזל טוב! התגמול מומן במלואו!'
      : 'התרומה נקלטה בהצלחה',
    totalContributed: outcome.totalContributed,
    targetAmount: outcome.targetAmount,
    remaining: outcome.remaining,
    completed: outcome.completed,
  });
}));

/**
 * POST /api/rewards/:id/fulfill
 * Parent confirms a fully-funded reward was actually handed over.
 */
router.post('/:id/fulfill', requireAuth, requireParent, safe('fulfill', async (req: AuthenticatedRequest, res: Response) => {
  const parent = req.user!;
  if (!parent.family) {
    res.status(400).json({ error: 'עליך להשתייך למשפחה' });
    return;
  }

  const outcome = await fulfillReward(req.params.id as string, parent.family.id, parent);
  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }

  if (outcome.targetChildId) {
    notifyRewardFulfilled(outcome.targetChildId, outcome.rewardTitle);
  }
  broadcastFamilyUpdate(parent.family.id);

  res.json({ message: 'התגמול סומן כמומש בהצלחה', rewardId: outcome.rewardId });
}));

/**
 * POST /api/rewards/:id/archive
 * Parent cancels a reward. Any coins already contributed are refunded to the
 * children who put them in.
 */
router.post('/:id/archive', requireAuth, requireParent, safe('archive', async (req: AuthenticatedRequest, res: Response) => {
  const parent = req.user!;
  if (!parent.family) {
    res.status(400).json({ error: 'עליך להשתייך למשפחה' });
    return;
  }

  const outcome = await archiveReward(req.params.id as string, parent.family.id);
  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }

  broadcastFamilyUpdate(parent.family.id);
  res.json({ message: 'התגמול בוטל וכל התרומות הוחזרו', refundedTotal: outcome.refundedTotal });
}));

export default router;
