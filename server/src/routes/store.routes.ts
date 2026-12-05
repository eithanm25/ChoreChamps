import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth, requireFamily, requireParent } from '../middleware/auth';
import { storeSearchLimiter } from '../middleware/rateLimit';
import { AliExpressError, isAffiliateStoreEnabled, searchProducts } from '../services/aliexpress';
import { toEnglishSearchQuery } from '../services/searchTranslation';
import { getPurchaseLink } from '../services/storeProducts';
import { currentPlan } from '../services/plans';

/**
 * The real product store, for parents only — children never search the
 * store, see prices, or get purchase links.
 */
const router = Router();

const MIN_QUERY_LENGTH = 2;
const MAX_QUERY_LENGTH = 80;
const MAX_PAGE = 10;

/** GET /api/store/status — whether the product store is on (AFFILIATE_ENABLED + keys). */
router.get('/status', requireAuth, requireParent, (_req: AuthenticatedRequest, res: Response) => {
  res.json({ enabled: isAffiliateStoreEnabled() });
});

/** GET /api/store/search?q=...&page=1 — one page of products. */
router.get(
  '/search',
  requireAuth,
  requireParent,
  requireFamily,
  storeSearchLimiter,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!isAffiliateStoreEnabled()) {
      res.status(503).json({ error: 'חנות המוצרים אינה זמינה כרגע' });
      return;
    }

    const query = String(req.query.q ?? '').replace(/\s+/g, ' ').trim();
    if (query.length < MIN_QUERY_LENGTH || query.length > MAX_QUERY_LENGTH) {
      res.status(400).json({ error: `חיפוש צריך להכיל בין ${MIN_QUERY_LENGTH} ל-${MAX_QUERY_LENGTH} תווים` });
      return;
    }
    const page = Math.min(MAX_PAGE, Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1));

    try {
      const family = req.user!.family!;
      const keywords = await toEnglishSearchQuery(query, { familyId: family.id, plan: currentPlan(family) });
      const result = await searchProducts(keywords, page);
      res.json({ products: result.products, hasMore: result.hasMore && page < MAX_PAGE, page });
    } catch (err) {
      console.error('[store/search] failed:', err instanceof AliExpressError ? err.message : err);
      res.status(502).json({ error: 'החיפוש בחנות לא זמין כרגע. נסו שוב בעוד רגע.' });
    }
  },
);

/**
 * POST /api/store/rewards/:id/purchase-link — the link a parent follows to buy
 * a reward's product (a tracking link, or a plain link for families in
 * NO_AFFILIATE_FAMILY_IDS). POST because it may generate and save a new link.
 */
router.post(
  '/rewards/:id/purchase-link',
  requireAuth,
  requireParent,
  requireFamily,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const outcome = await getPurchaseLink(req.params.id as string, req.user!.family!.id);
      if (!outcome.ok) {
        res.status(outcome.status).json({ error: outcome.error });
        return;
      }
      res.json({ url: outcome.url });
    } catch (err) {
      console.error('[store/purchase-link] failed:', err);
      res.status(500).json({ error: 'לא הצלחנו להכין את הקישור לרכישה כרגע. נסו שוב בעוד רגע.' });
    }
  },
);

export default router;
