import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../middleware/auth';
import { directUploadLimiter } from '../middleware/rateLimit';
import { UserRole } from '../entities/User';
import { entitlementsFor, plansEnforced } from '../services/plans';
import { trackEvent } from '../services/analytics';
import { createPendingPdfUpload, MAX_DIRECT_PDF_BYTES, type DirectUploadPurpose } from '../services/directUploads';

const router = Router();

/**
 * POST /api/uploads/pdf-url
 * Body: { purpose: 'reference' | 'submission', size: number }
 *
 * Returns { key, uploadUrl } — the browser PUTs the PDF to uploadUrl with
 * Content-Type: application/pdf, then sends `key` with the task creation
 * (parents, 'reference') or proof submission (children, 'submission'). See
 * services/directUploads.ts for why PDFs bypass the API server.
 */
router.post('/pdf-url', requireAuth, directUploadLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const { purpose, size } = req.body as { purpose?: unknown; size?: unknown };
  const user = req.user!;

  if (purpose !== 'reference' && purpose !== 'submission') {
    res.status(400).json({ error: 'סוג העלאה לא תקין' });
    return;
  }
  const expectedRole = purpose === 'reference' ? UserRole.PARENT : UserRole.CHILD;
  if (user.role !== expectedRole) {
    res.status(403).json({ error: 'אין לך הרשאה להעלות קובץ זה' });
    return;
  }
  if (!user.family) {
    res.status(400).json({ error: 'עליך להשתייך למשפחה כדי להעלות קבצים' });
    return;
  }
  // The Free plan's one lifetime PDF is only counted when the task/submission
  // is saved (claimPdfKeysOrReject in task.routes.ts) — here we just refuse
  // early when it's already used.
  const entitlements = entitlementsFor(user.family);
  if (!entitlements.pdfUploads) {
    trackEvent('upgrade_gate_hit', { familyId: user.family.id, userId: user.id, plan: entitlements.plan, props: { feature: 'pdf' } });
    const error = plansEnforced(user.family.id) && entitlements.plan === 'free'
      ? 'ניצלתם את קובץ ה-PDF של המסלול החינמי — במנוי צ׳אמפ אפשר לצרף PDF לכל משימה. אפשר להמשיך עם תמונות'
      : 'העלאת קבצי PDF זמינה במנוי צ׳אמפ — במסלול החינמי אפשר לצרף תמונות';
    res.status(403).json({ error, upgrade: 'pdf' });
    return;
  }

  const parsedSize = Number(size);
  if (!Number.isFinite(parsedSize) || parsedSize <= 0) {
    res.status(400).json({ error: 'גודל הקובץ אינו תקין' });
    return;
  }
  if (parsedSize > MAX_DIRECT_PDF_BYTES) {
    res.status(400).json({ error: `כל קובץ PDF חייב להיות עד ${MAX_DIRECT_PDF_BYTES / (1024 * 1024)}MB` });
    return;
  }

  try {
    const upload = await createPendingPdfUpload(purpose as DirectUploadPurpose, user.family.id);
    res.json(upload);
  } catch (err) {
    console.error('[uploads/pdf-url] failed to create upload URL:', err);
    res.status(500).json({ error: 'שגיאה בהכנת העלאת הקובץ. נסו שוב בעוד רגע.' });
  }
});

export default router;
