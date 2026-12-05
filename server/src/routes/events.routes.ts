import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth, requireFamily, requireParent } from '../middleware/auth';
import { eventsLimiter } from '../middleware/rateLimit';
import { CLIENT_EVENT_NAMES, trackEvent, type EventName } from '../services/analytics';
import { currentPlan } from '../services/plans';

/**
 * POST /api/events — { name, props? } from the parent's app: upgrade screens
 * shown/clicked, checkout opened, cancellation reason. Only CLIENT_EVENT_NAMES
 * are accepted, and props are limited to a few short scalar values (no free
 * text beyond a short reason code), so nothing personal can be stored here.
 * The family, user and plan are taken from the session, never from the body.
 */
const router = Router();

const MAX_PROPS = 6;
const MAX_KEY_LENGTH = 32;
const MAX_VALUE_LENGTH = 64;

function cleanProps(raw: unknown): Record<string, string | number | boolean> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, MAX_PROPS)) {
    if (!/^[a-zA-Z_]+$/.test(key) || key.length > MAX_KEY_LENGTH) continue;
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string' && /^[a-z0-9_-]+$/i.test(value) && value.length <= MAX_VALUE_LENGTH) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

router.post('/', requireAuth, requireParent, requireFamily, eventsLimiter, (req: AuthenticatedRequest, res: Response) => {
  const { name, props } = req.body as { name?: unknown; props?: unknown };
  if (typeof name !== 'string' || !CLIENT_EVENT_NAMES.includes(name as EventName)) {
    res.status(400).json({ error: 'unknown event' });
    return;
  }
  const user = req.user!;
  const family = user.family!;
  trackEvent(name as EventName, {
    familyId: family.id,
    userId: user.id,
    plan: currentPlan(family),
    props: cleanProps(props) ?? undefined,
  });
  res.status(204).end();
});

export default router;
