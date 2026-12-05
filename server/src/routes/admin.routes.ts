import { Router, Response } from 'express';
import { AppDataSource } from '../data-source';
import { Family } from '../entities/Family';
import { AuthenticatedRequest, requireAuth } from '../middleware/auth';
import { requireAdmin } from '../middleware/admin';
import { trackEvent } from '../services/analytics';
import { buildAiCostReport } from '../services/aiCostReport';
import { currentPlan, FREE_AI_CHECKS, TRIAL_AI_CHECKS, type Plan } from '../services/plans';

/**
 * Admin dashboard API (/api/admin) — read-only. Every route checks admin
 * status on the server (requireAuth + requireAdmin, see middleware/admin.ts);
 * non-admins get a 404. Families are shown by id and parent email only —
 * never children's names or photos, homework, or store product data. Every
 * view is logged as an admin_viewed event (who, which section, when).
 */
const router = Router();
router.use(requireAuth, requireAdmin);

const DAY_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function logView(req: AuthenticatedRequest, section: string, extra: Record<string, string> = {}): void {
  trackEvent('admin_viewed', { userId: req.user!.id, familyId: null, props: { section, ...extra } });
}

/** ?days=7|30|90 (default 30), or 'all'. */
function periodStart(raw: unknown): { days: number | null; since: Date } {
  if (raw === 'all') return { days: null, since: new Date(0) };
  const days = [7, 30, 90].includes(Number(raw)) ? Number(raw) : 30;
  return { days, since: new Date(Date.now() - days * DAY_MS) };
}

function send500(res: Response, label: string, err: unknown): void {
  console.error(`[admin/${label}] failed:`, err);
  res.status(500).json({ error: 'שגיאה בטעינת הנתונים' });
}

/** GET /api/admin/me — 200 for admins (shows the "ניהול" link), 404 for everyone else. */
router.get('/me', (_req: AuthenticatedRequest, res: Response) => {
  res.json({ admin: true });
});

/** Overview: families by plan, trials, new signups. */
router.get('/overview', async (req: AuthenticatedRequest, res: Response) => {
  try {
    logView(req, 'overview');
    const families = await AppDataSource.getRepository(Family).find({
      select: { id: true, tier: true, trialEndsAt: true, createdAt: true },
    });
    const now = Date.now();
    const byPlan: Record<Plan, number> = { free: 0, trial: 0, premium: 0 };
    let trialsEndingSoon = 0;
    for (const family of families) {
      const plan = currentPlan(family);
      byPlan[plan]++;
      if (plan === 'trial' && family.trialEndsAt && family.trialEndsAt.getTime() - now <= 3 * DAY_MS) trialsEndingSoon++;
    }
    const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    res.json({
      totalFamilies: families.length,
      byPlan,
      activeTrials: byPlan.trial,
      trialsEndingIn3Days: trialsEndingSoon,
      newThisWeek: families.filter((f) => f.createdAt.getTime() >= now - 7 * DAY_MS).length,
      newThisMonth: families.filter((f) => f.createdAt >= monthStart).length,
      plansEnforced: process.env.PLANS_ENFORCED === 'true',
    });
  } catch (err) {
    send500(res, 'overview', err);
  }
});

const FUNNEL_STEPS = ['trial_started', 'upgrade_screen_shown', 'upgrade_screen_clicked', 'checkout_opened', 'subscription_started'] as const;
const EXIT_EVENTS = ['subscription_canceled', 'downgraded_to_free', 'trial_denied'] as const;

/** Conversion funnel: families that reached each step in the period, plus exits. */
router.get('/funnel', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { days, since } = periodStart(req.query.days);
    logView(req, 'funnel');
    const rows: Array<{ name: string; families: string; events: string }> = await AppDataSource.query(
      `SELECT name, COUNT(DISTINCT "familyId") AS families, COUNT(*) AS events
         FROM analytics_events
        WHERE "createdAt" >= $1 AND name = ANY($2)
        GROUP BY name`,
      [since, [...FUNNEL_STEPS, ...EXIT_EVENTS, 'trial_ended']],
    );
    const ended: Array<{ converted: string | null; families: string }> = await AppDataSource.query(
      `SELECT props->>'converted' AS converted, COUNT(DISTINCT "familyId") AS families
         FROM analytics_events WHERE name = 'trial_ended' AND "createdAt" >= $1 GROUP BY 1`,
      [since],
    );
    const find = (name: string) => rows.find((r) => r.name === name);
    res.json({
      days,
      steps: FUNNEL_STEPS.map((name) => ({ name, families: Number(find(name)?.families ?? 0), events: Number(find(name)?.events ?? 0) })),
      exits: EXIT_EVENTS.map((name) => ({ name, families: Number(find(name)?.families ?? 0), events: Number(find(name)?.events ?? 0) })),
      trialsEnded: {
        converted: Number(ended.find((r) => r.converted === 'true')?.families ?? 0),
        notConverted: Number(ended.find((r) => r.converted === 'false')?.families ?? 0),
      },
    });
  } catch (err) {
    send500(res, 'funnel', err);
  }
});

/** Locked features parents hit most (upgrade_gate_hit by feature). */
router.get('/locked-features', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { days, since } = periodStart(req.query.days);
    logView(req, 'locked_features');
    const rows: Array<{ feature: string | null; hits: string; families: string }> = await AppDataSource.query(
      `SELECT props->>'feature' AS feature, COUNT(*) AS hits, COUNT(DISTINCT "familyId") AS families
         FROM analytics_events
        WHERE name = 'upgrade_gate_hit' AND "createdAt" >= $1
        GROUP BY 1 ORDER BY hits DESC`,
      [since],
    );
    const shown: Array<{ feature: string | null; n: string }> = await AppDataSource.query(
      `SELECT props->>'feature' AS feature, COUNT(*) AS n
         FROM analytics_events WHERE name = 'upgrade_screen_shown' AND "createdAt" >= $1 GROUP BY 1`,
      [since],
    );
    res.json({
      days,
      features: rows.map((r) => ({
        feature: r.feature ?? 'unknown',
        hits: Number(r.hits),
        families: Number(r.families),
        upgradeScreensShown: Number(shown.find((s) => s.feature === r.feature)?.n ?? 0),
      })),
    });
  } catch (err) {
    send500(res, 'locked-features', err);
  }
});

/** AI costs for a month (?month=YYYY-MM, default this month). */
router.get('/ai-costs', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const report = await buildAiCostReport(typeof req.query.month === 'string' ? req.query.month : undefined);
    logView(req, 'ai_costs', { month: report.month });
    res.json(report);
  } catch (err) {
    send500(res, 'ai-costs', err);
  }
});

const PAGE_SIZE = 50;

/** Families list (?q= parent email or family id, ?page=). */
router.get('/families', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
    logView(req, 'families');
    const params: unknown[] = [];
    let where = '';
    if (q) {
      params.push(`%${q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      where = `WHERE f.id::text ILIKE $1 OR EXISTS (SELECT 1 FROM users p WHERE p."familyId" = f.id AND p.role = 'parent' AND LOWER(p.email) LIKE $1)`;
    }
    params.push(PAGE_SIZE + 1, (page - 1) * PAGE_SIZE);
    const rows: Array<{ id: string; tier: Family['tier']; trialEndsAt: Date | null; createdAt: Date; emails: string[] | null }> =
      await AppDataSource.query(
        `SELECT f.id, f.tier, f."trialEndsAt", f."createdAt",
                (SELECT ARRAY_AGG(p.email ORDER BY p.email) FROM users p
                  WHERE p."familyId" = f.id AND p.role = 'parent' AND p.email IS NOT NULL) AS emails
           FROM families f ${where}
          ORDER BY f."createdAt" DESC
          LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
    res.json({
      page,
      hasMore: rows.length > PAGE_SIZE,
      families: rows.slice(0, PAGE_SIZE).map((r) => ({
        familyId: r.id,
        parentEmails: r.emails ?? [],
        plan: currentPlan({ id: r.id, tier: r.tier, trialEndsAt: r.trialEndsAt }),
        trialEndsAt: r.trialEndsAt,
        createdAt: r.createdAt,
      })),
    });
  } catch (err) {
    send500(res, 'families', err);
  }
});

/** One family: plan, trial dates, AI usage, and its event timeline. */
router.get('/families/:id', async (req: AuthenticatedRequest, res: Response) => {
  const familyId = req.params.id as string;
  if (!UUID.test(familyId)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  try {
    const family = await AppDataSource.getRepository(Family).findOne({ where: { id: familyId } });
    if (!family) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    logView(req, 'family', { target_family: familyId });
    const [parents, childCount, ai, events]: [Array<{ email: string | null }>, Array<{ n: string }>, Array<{ calls: string; usd: string | null; month_usd: string | null }>, Array<{ name: string; plan: string | null; props: Record<string, unknown> | null; createdAt: Date }>] =
      await Promise.all([
        AppDataSource.query(`SELECT email FROM users WHERE "familyId" = $1 AND role = 'parent' ORDER BY email`, [familyId]),
        AppDataSource.query(`SELECT COUNT(*) AS n FROM users WHERE "familyId" = $1 AND role = 'child'`, [familyId]),
        AppDataSource.query(
          `SELECT COUNT(*) AS calls, SUM("costUsd") AS usd,
                  SUM("costUsd") FILTER (WHERE "createdAt" >= date_trunc('month', now())) AS month_usd
             FROM ai_usage WHERE "familyId" = $1`,
          [familyId],
        ),
        AppDataSource.query(
          `SELECT name, plan, props, "createdAt" FROM analytics_events
            WHERE "familyId" = $1 ORDER BY "createdAt" DESC LIMIT 300`,
          [familyId],
        ),
      ]);
    res.json({
      familyId,
      parentEmails: parents.map((p) => p.email).filter((e): e is string => !!e),
      childCount: Number(childCount[0]?.n ?? 0),
      plan: currentPlan(family),
      tier: family.tier,
      createdAt: family.createdAt,
      trial: { startedAt: family.trialStartedAt, endsAt: family.trialEndsAt, source: family.trialSource },
      aiChecks: {
        freeUsed: family.freeAiUsed,
        freeLimit: FREE_AI_CHECKS,
        trialUsed: family.trialAiUsed,
        trialLimit: TRIAL_AI_CHECKS,
        lifetimeTotal: family.aiUsageCount,
      },
      freePdfUsed: family.freePdfUsed,
      aiCost: { calls: Number(ai[0]?.calls ?? 0), totalUsd: Number(ai[0]?.usd ?? 0), thisMonthUsd: Number(ai[0]?.month_usd ?? 0) },
      events,
    });
  } catch (err) {
    send500(res, 'family', err);
  }
});

export default router;
