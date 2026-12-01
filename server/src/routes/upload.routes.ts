import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../middleware/auth';
import { directUploadLimiter } from '../middleware/rateLimit';
import { UserRole } from '../entities/User';
import { SubscriptionTier } from '../entities/Family';
import { tierAllowsPdfUploads } from '../utils/subscriptionLimits';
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
  if (!tierAllowsPdfUploads(user.family.tier ?? SubscriptionTier.FREE)) {
    res.status(403).json({ error: 'העלאת קבצי PDF זמינה במנוי צ׳אמפ בלבד' });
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
