import { Router, Response, NextFunction } from 'express';
import { AppDataSource } from '../data-source';
import { Task, TaskStatus, TaskFrequency } from '../entities/Task';
import { Submission, AiReview } from '../entities/Submission';
import { ChildProfile } from '../entities/ChildProfile';
import { UserRole, User } from '../entities/User';
import { Family, SubscriptionTier } from '../entities/Family';
import {
  AuthenticatedRequest,
  requireAuth,
  requireChild,
  requireParent,
  requireFamily,
} from '../middleware/auth';
import { submitLimiter } from '../middleware/rateLimit';
import { canAcceptTask, canCancelSubmission, childHasPendingTask } from '../services/taskGuardrails';
import { parseReviewAction, runReview } from '../services/taskReview';
import {
  reviewChorePhoto,
  isSupportedVisionImage,
  type ReviewImage,
} from '../services/aiVision';
import { compressPhoto } from '../services/imageProcessing';
import {
  uploadObject,
  downloadObject,
  deleteObjects,
  contentTypeForKey,
  publicUrlForKey,
} from '../services/storage';
import { toTaskDto, toPublicMember } from '../utils/serializers';
import { notifyTaskApproved, notifyTaskAssigned, notifyTaskOpenForClaim, notifyTaskSubmitted } from '../services/oneSignal';
import { broadcastFamilyUpdate } from '../services/realtime';
import { runInBackground } from '../services/backgroundJobs';
import {
  claimPendingPdfs,
  DirectUploadError,
  parsePdfKeysField,
  type DirectUploadPurpose,
} from '../services/directUploads';
import { generateDueRecurringTasks, buildOccurrenceFromTemplate } from '../services/recurringTasks';
import { enforceDueDeadlines } from '../services/taskDeadlines';
import {
  FREE_TIER_AI_LIMIT,
  MAX_DAILY_SUBMISSIONS_PER_FAMILY,
  MAX_EXECUTION_PHOTOS_BY_TIER,
  MAX_PENDING_TASKS_PER_FAMILY,
  MAX_REFERENCE_PHOTOS_BY_TIER,
  tierAllowsPdfUploads,
} from '../utils/subscriptionLimits';
import multer from 'multer';
import { MoreThanOrEqual } from 'typeorm';
import {
  copyReferenceFiles,
  recurringTemplatePrefix,
  referenceKeysSafeToDelete,
  taskReferencePrefix,
} from '../services/referenceFiles';

// Files are held in memory, then compressed and streamed to object storage
// (Cloudflare R2) — nothing touches the local disk.
const storage = multer.memoryStorage();

const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

/**
 * Compress an uploaded image and store it in R2. Returns the object key to
 * persist on the task/submission. PDFs never arrive here — they're uploaded
 * straight to R2 by the browser (see services/directUploads.ts).
 */
async function storeUpload(file: Express.Multer.File, prefix: string): Promise<string> {
  const { buffer, contentType } = await compressPhoto(file.buffer, file.mimetype);
  return uploadObject(buffer, contentType, prefix);
}

/** Upload every file; on any failure, delete whichever ones did make it to R2 and rethrow. */
async function storeAllOrNothing(files: Express.Multer.File[], prefix: string): Promise<string[]> {
  const results = await Promise.allSettled(files.map((f) => storeUpload(f, prefix)));
  const keys = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failure) {
    await deleteObjects(keys);
    throw failure.reason;
  }
  return keys;
}

/**
 * Stores a new task's reference photos after POST /api/tasks has already
 * responded, then points the owning task row at them (`ownerPrefix` is
 * references/ for a normal task, recurring/ for a recurring template). For a
 * recurring chore, the first occurrence (`occurrenceId`) then gets its own
 * copy of the photos, alongside the PDF copies it got at creation. If the
 * parent deleted a task in the meantime its UPDATE matches nothing and the
 * files are removed again. A failed upload leaves the task in place with only
 * its PDFs — reference files were optional to begin with.
 */
function attachReferencePhotosInBackground(
  familyId: string,
  owner: { taskId: string; prefix: string },
  files: Express.Multer.File[],
  pdfKeys: string[],
  occurrenceId: string | null,
): void {
  runInBackground(`reference photos for ${owner.taskId}`, async () => {
    const taskRepo = AppDataSource.getRepository(Task);
    const imageKeys = await storeAllOrNothing(files, owner.prefix);
    const result = await taskRepo.update({ id: owner.taskId }, { referencePhotoUrls: [...pdfKeys, ...imageKeys] });
    if (!result.affected) {
      await deleteObjects(imageKeys);
      return;
    }

    if (occurrenceId) {
      const occurrence = await taskRepo.findOne({ where: { id: occurrenceId } });
      if (occurrence) {
        const copies = await copyReferenceFiles(imageKeys, taskReferencePrefix(familyId));
        const updated = await taskRepo.update(
          { id: occurrenceId },
          { referencePhotoUrls: [...(occurrence.referencePhotoUrls ?? []), ...copies] },
        );
        if (!updated.affected) {
          await deleteObjects(copies);
        }
      }
    }
    broadcastFamilyUpdate(familyId);
  });
}

interface ReviewMaterial {
  images: ReviewImage[];
  /** Public URLs — Anthropic fetches PDFs itself, so they never pass through this server. */
  pdfUrls: string[];
}

/**
 * Gather stored files as review material for the AI: images are downloaded
 * (they're small — compressed on upload), PDFs are passed by public URL.
 * Unreadable or unsupported objects are skipped — the review proceeds with
 * whatever loaded.
 */
async function loadReviewMaterial(keys: string[]): Promise<ReviewMaterial> {
  const material: ReviewMaterial = { images: [], pdfUrls: [] };
  for (const key of keys) {
    const mediaType = contentTypeForKey(key);
    try {
      if (mediaType === 'application/pdf') {
        material.pdfUrls.push(publicUrlForKey(key));
      } else if (mediaType && isSupportedVisionImage(mediaType)) {
        material.images.push({ buffer: await downloadObject(key), mediaType });
      }
    } catch (err) {
      console.warn(`[tasks] could not load ${key} for AI review:`, err);
    }
  }
  return material;
}

interface SubmissionJob {
  task: Task;
  submissionId: string;
  childName: string;
  files: Express.Multer.File[];
  /** Proof PDFs already claimed into R2 at request time — stored alongside the images, never sent to the AI. */
  pdfKeys: string[];
  wantsAiReview: boolean;
  /** What the task's status was before this submission flipped it to COMPLETED — restored if processing fails. */
  previousStatus: TaskStatus;
}

/**
 * The slow half of POST /:taskId/submit, run after the child already has their
 * response: compress + upload the proof photos, run the AI review, then fill
 * them into the submission row that was created empty. The parent's push
 * notification is only sent once this finishes, so it never points at a
 * half-processed submission.
 *
 * If the task was deleted meanwhile (the submission cascades with it), the
 * UPDATE matches nothing and the uploaded photos are removed again. If
 * processing itself fails, the submission is withdrawn and the task goes back
 * to its previous status so the child can simply submit again.
 */
function processSubmissionInBackground(job: SubmissionJob): void {
  const { task, submissionId, childName, files, pdfKeys, wantsAiReview, previousStatus } = job;

  runInBackground(`submission ${submissionId}`, async () => {
    let photoKeys: string[] = [];
    try {
      // compressPhoto never throws; the compressed buffers are reused for the
      // AI call, so there is no download round-trip.
      const processed = await Promise.all(files.map((file) => compressPhoto(file.buffer, file.mimetype)));
      const uploads = await Promise.allSettled(
        processed.map((p) => uploadObject(p.buffer, p.contentType, `submissions/${task.id}`)),
      );
      photoKeys = uploads.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      const uploadFailure = uploads.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (uploadFailure) {
        throw uploadFailure.reason;
      }

      let aiSummary: AiReview | null = null;
      if (wantsAiReview) {
        const executionPhotos: ReviewImage[] = [];
        for (const p of processed) {
          if (isSupportedVisionImage(p.contentType)) {
            executionPhotos.push({ buffer: p.buffer, mediaType: p.contentType });
          }
        }
        // Proof PDFs are already in R2 (uploaded directly by the browser).
        const proof = await loadReviewMaterial(pdfKeys);

        if (executionPhotos.length + proof.pdfUrls.length > 0) {
          const reference = await loadReviewMaterial(task.referencePhotoUrls ?? []);
          // reviewChorePhoto never throws — it returns null when the review is unavailable.
          aiSummary = await reviewChorePhoto({
            executionPhotos,
            executionPdfUrls: proof.pdfUrls,
            referencePhotos: reference.images,
            referencePdfUrls: reference.pdfUrls,
            title: task.title,
            description: task.description,
          });

          // Only a review that actually ran counts against quota — an outage or
          // missing API key shouldn't cost the family one of their free checks.
          if (aiSummary !== null) {
            await AppDataSource.getRepository(Family).increment({ id: task.family.id }, 'aiUsageCount', 1);
          }
        }
      }

      const result = await AppDataSource.getRepository(Submission).update(
        { id: submissionId },
        { photoUrls: [...pdfKeys, ...photoKeys], aiSummary: aiSummary as Submission['aiSummary'] },
      );
      if (!result.affected) {
        await deleteObjects([...pdfKeys, ...photoKeys]);
        return;
      }

      notifyTaskSubmitted(task.family.id, childName, task.title);
      broadcastFamilyUpdate(task.family.id);
    } catch (err) {
      console.error(`[tasks/submit] background processing failed for submission ${submissionId}; withdrawing it:`, err);
      await deleteObjects([...pdfKeys, ...photoKeys]);
      await AppDataSource.transaction(async (manager) => {
        await manager.delete(Submission, { id: submissionId });
        await manager
          .createQueryBuilder()
          .update(Task)
          .set({ status: previousStatus, rejectionNote: task.rejectionNote })
          .where('id = :taskId AND status = :completed', { taskId: task.id, completed: TaskStatus.COMPLETED })
          .execute();
      });
      broadcastFamilyUpdate(task.family.id);
    }
  });
}

// Multipart bodies carry images only. PDFs (Premium) are uploaded by the
// browser straight to R2 and referenced by key in the `pdfKeys` field — see
// services/directUploads.ts — so this process never buffers one in memory.
const imageOnlyFilter: multer.Options['fileFilter'] = (req, file, cb) => {
  if (!file.mimetype.startsWith('image/')) {
    cb(new Error('רק קבצי תמונה מותרים'));
    return;
  }
  cb(null, true);
};

/** One multer instance per tier, built once — the file-count cap varies by tier. */
function buildExecutionUpload(tier: SubscriptionTier): ReturnType<typeof multer> {
  return multer({
    storage,
    limits: { fileSize: MAX_PHOTO_BYTES, files: MAX_EXECUTION_PHOTOS_BY_TIER[tier] },
    fileFilter: imageOnlyFilter,
  });
}

const executionUploadByTier: Record<SubscriptionTier, ReturnType<typeof multer>> = {
  [SubscriptionTier.FREE]: buildExecutionUpload(SubscriptionTier.FREE),
  [SubscriptionTier.PREMIUM]: buildExecutionUpload(SubscriptionTier.PREMIUM),
};

/**
 * Reference photo upload (task creation) — how many files are accepted varies
 * by tier (see subscriptionLimits.ts's MAX_REFERENCE_PHOTOS_BY_TIER — FREE: 1,
 * PREMIUM: 10, PDFs included in that count but uploaded directly to R2).
 */
function buildReferenceUpload(tier: SubscriptionTier): ReturnType<typeof multer> {
  return multer({
    storage,
    limits: { fileSize: MAX_PHOTO_BYTES, files: MAX_REFERENCE_PHOTOS_BY_TIER[tier] },
    fileFilter: imageOnlyFilter,
  });
}

/**
 * Validates and claims the `pdfKeys` field alongside `imageCount` multipart
 * images: the family's tier must allow PDFs and the combined count must fit
 * `maxFiles`. Returns the permanent keys, or sends a 400/403 and returns null.
 */
async function claimPdfKeysOrReject(
  res: Response,
  rawPdfKeys: unknown,
  opts: {
    purpose: DirectUploadPurpose;
    familyId: string;
    tier: SubscriptionTier;
    imageCount: number;
    maxFiles: number;
    finalPrefix: string;
  },
): Promise<string[] | null> {
  try {
    const pendingKeys = parsePdfKeysField(rawPdfKeys);
    if (pendingKeys.length === 0) {
      return [];
    }
    if (!tierAllowsPdfUploads(opts.tier)) {
      res.status(403).json({ error: 'העלאת קבצי PDF זמינה במנוי צ׳אמפ בלבד' });
      return null;
    }
    if (pendingKeys.length + opts.imageCount > opts.maxFiles) {
      res.status(400).json({ error: `אפשר לצרף עד ${opts.maxFiles} קבצים` });
      return null;
    }
    return await claimPendingPdfs(pendingKeys, opts.purpose, opts.familyId, opts.finalPrefix);
  } catch (err) {
    if (err instanceof DirectUploadError) {
      res.status(400).json({ error: err.message });
      return null;
    }
    console.error('[tasks] failed to claim uploaded PDFs:', err);
    res.status(500).json({ error: 'שגיאה בשמירת קבצי ה-PDF. נסו שוב בעוד רגע.' });
    return null;
  }
}

const referenceUploadByTier: Record<SubscriptionTier, ReturnType<typeof multer>> = {
  [SubscriptionTier.FREE]: buildReferenceUpload(SubscriptionTier.FREE),
  [SubscriptionTier.PREMIUM]: buildReferenceUpload(SubscriptionTier.PREMIUM),
};

function multerErrorMessage(err: unknown): string {
  return err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE'
    ? 'כל קובץ חייב להיות עד 8MB'
    : err instanceof Error
      ? err.message
      : 'שגיאה בהעלאת הקבצים';
}

/**
 * Wraps upload.array so a rejected file (wrong type, too large, too many)
 * reaches the client as a 400 instead of falling through to Express's default
 * error handler, which would return an opaque 500 with a stack trace.
 *
 * The multer instance is picked by the caller's family tier — requireAuth has
 * already loaded req.user.family (with its `tier` column) by the time this
 * runs, so no extra DB round-trip is needed here.
 */
function handlePhotoUpload(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const tier = req.user?.family?.tier ?? SubscriptionTier.FREE;
  const maxFiles = MAX_EXECUTION_PHOTOS_BY_TIER[tier];
  executionUploadByTier[tier].array('photos', maxFiles)(req, res, (err: unknown) => {
    if (err) {
      res.status(400).json({ error: multerErrorMessage(err) });
      return;
    }
    next();
  });
}

/** Only an explicit false-ish value opts a task out of AI review — everything else (including omitted) defaults to opted-in. */
function parseAiReviewFlag(value: unknown): boolean {
  return !(value === false || value === 'false');
}

/**
 * Optional multi-file upload for the parent's reference photo(s)/PDF (blank
 * worksheet/test, or a golden-standard chore example) at task creation. Absent
 * is fine — req.files simply stays empty. Max count is tier-gated.
 */
function handleReferencePhotoUpload(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const tier = req.user?.family?.tier ?? SubscriptionTier.FREE;
  const maxFiles = MAX_REFERENCE_PHOTOS_BY_TIER[tier];
  referenceUploadByTier[tier].array('referencePhoto', maxFiles)(req, res, (err: unknown) => {
    if (err) {
      res.status(400).json({ error: multerErrorMessage(err) });
      return;
    }
    next();
  });
}

const router = Router();

/**
 * POST /api/tasks/
 * Parent creates a new task for their family. Accepts multipart/form-data with
 * an optional single 'referencePhoto' file (a blank worksheet/test to grade
 * against, or a "golden standard" example of a finished chore) — but a plain
 * JSON body still works too, since express.json() already parses it before
 * this route's multer middleware runs and multer skips non-multipart requests.
 */
router.post(
  '/',
  requireAuth,
  requireParent,
  handleReferencePhotoUpload,
  async (req: AuthenticatedRequest, res: Response) => {
    const {
      title,
      description,
      basePrice,
      maxBonusPrice,
      assignedToId,
      useAiReview,
      isRecurring,
      frequency,
      dueAt,
      latePenaltyAmount,
      deadlineDurationMinutes,
      pdfKeys,
    } = req.body as {
      title?: string;
      description?: string;
      basePrice?: unknown;
      maxBonusPrice?: unknown;
      assignedToId?: string | null; // חילוץ השדה החדש מהבקשה
      /** Parent's AI-review checkbox. Arrives as a real boolean from JSON, or 'true'/'false' string from multipart form fields. Defaults to true (opted in) when omitted. */
      useAiReview?: unknown;
      /** "משימה מחזורית?" checkbox — same boolean-or-string-boolean shape as useAiReview. */
      isRecurring?: unknown;
      /** Required, and validated against TaskFrequency, only when isRecurring is truthy. */
      frequency?: unknown;
      /** ISO timestamp, computed client-side from the parent's hours+minutes input — fixed at creation, never recalculated. Only used when NOT recurring — see deadlineDurationMinutes for the recurring case. Omit for no deadline. */
      dueAt?: unknown;
      /** Coins docked per child (if open) or from the assignee (if pending) when a deadline passes unmet. Only meaningful alongside a deadline. */
      latePenaltyAmount?: unknown;
      /** Recurring-only deadline, as a raw minute count (parent's hours+minutes input, combined client-side) — a template has no fixed dueAt of its own; every clone it generates computes its own fresh one from this duration. */
      deadlineDurationMinutes?: unknown;
      /** JSON array of pending R2 keys for reference PDFs the browser already uploaded directly (see services/directUploads.ts). */
      pdfKeys?: unknown;
    };

    if (!title || typeof title !== 'string') {
      res.status(400).json({ error: 'title is required' });
      return;
    }

    // basePrice/maxBonusPrice arrive as real numbers from a JSON body, or as
    // strings from multipart form fields (FormData always stringifies) — Number()
    // handles both, and NaN correctly rejects anything that's neither.
    const parsedBasePrice = Number(basePrice);
    const parsedMaxBonusPrice = Number(maxBonusPrice);
    if (!Number.isFinite(parsedBasePrice) || !Number.isFinite(parsedMaxBonusPrice)) {
      res.status(400).json({ error: 'basePrice and maxBonusPrice are required and must be numbers' });
      return;
    }
    // basePrice must be a real positive payout (a $0/negative task pays out
    // nothing, or worse, could go negative at approval); maxBonusPrice may be
    // exactly 0 (a parent opting out of AI-scored bonus pay), just never negative.
    if (parsedBasePrice <= 0 || parsedMaxBonusPrice < 0) {
      res.status(400).json({ error: 'basePrice must be greater than 0, and maxBonusPrice cannot be negative' });
      return;
    }

    // Same boolean-or-string-boolean parsing as parseAiReviewFlag, but opt-in
    // (missing/false-ish defaults to false) rather than opt-out.
    const wantsRecurring = isRecurring === true || isRecurring === 'true';
    let taskFrequency: TaskFrequency | null = null;
    if (wantsRecurring) {
      const validFrequencies: string[] = Object.values(TaskFrequency);
      if (typeof frequency !== 'string' || !validFrequencies.includes(frequency)) {
        res.status(400).json({ error: 'תדירות המשימה המחזורית חייבת להיות "כל יום", "כל שבוע" או "כל חודש"' });
        return;
      }
      taskFrequency = frequency as TaskFrequency;
    }

    // Optional deadline. Two shapes, mutually exclusive with isRecurring:
    //  - Plain task: dueAt is an absolute ISO timestamp the client already
    //    computed from the parent's hours+minutes input — the server only
    //    validates it's a real, strictly-future moment, never does the date
    //    math itself (keeps client/server clock interpretation from ever
    //    disagreeing).
    //  - Recurring template: deadlineDurationMinutes is a raw duration — a
    //    template never has a fixed moment of its own (see Task.dueAt's
    //    docstring), so there's no "future" to validate against here; each
    //    clone computes its own dueAt at generation time instead.
    let parsedDueAt: Date | null = null;
    let parsedLatePenalty: string | null = null;
    let parsedDeadlineDurationMinutes: number | null = null;

    if (wantsRecurring) {
      if (deadlineDurationMinutes !== undefined && deadlineDurationMinutes !== null && deadlineDurationMinutes !== '') {
        const minutes = Number(deadlineDurationMinutes);
        if (!Number.isFinite(minutes) || !Number.isInteger(minutes) || minutes <= 0) {
          res.status(400).json({ error: 'משך הטיימר חייב להיות מספר דקות שלם וגדול מאפס' });
          return;
        }
        parsedDeadlineDurationMinutes = minutes;

        const parsedPenalty = latePenaltyAmount === undefined || latePenaltyAmount === '' ? 0 : Number(latePenaltyAmount);
        if (!Number.isFinite(parsedPenalty) || parsedPenalty < 0) {
          res.status(400).json({ error: 'קנס האיחור חייב להיות מספר אפס או חיובי' });
          return;
        }
        parsedLatePenalty = parsedPenalty.toFixed(2);
      }
    } else if (dueAt !== undefined && dueAt !== null && dueAt !== '') {
      const candidate = new Date(dueAt as string);
      if (Number.isNaN(candidate.getTime()) || candidate.getTime() <= Date.now()) {
        res.status(400).json({ error: 'מועד היעד של המשימה חייב להיות תקין ובעתיד' });
        return;
      }
      parsedDueAt = candidate;

      const parsedPenalty = latePenaltyAmount === undefined || latePenaltyAmount === '' ? 0 : Number(latePenaltyAmount);
      if (!Number.isFinite(parsedPenalty) || parsedPenalty < 0) {
        res.status(400).json({ error: 'קנס האיחור חייב להיות מספר אפס או חיובי' });
        return;
      }
      parsedLatePenalty = parsedPenalty.toFixed(2);
    }

    const parent = req.user!;
    if (!parent.family) {
      res.status(400).json({ error: 'You must belong to a family to create tasks' });
      return;
    }

    const taskRepo = AppDataSource.getRepository(Task);
    const userRepo = AppDataSource.getRepository(User);

    // Anti-abuse: flat cap on concurrently pending tasks per family, regardless
    // of tier — stops a runaway script (or a compromised account) from flooding
    // the board with unlimited assignments. isRecurring: false — a hidden
    // recurring template holding "pending" status internally doesn't count;
    // it was never a real, visible pending task to begin with.
    const pendingTaskCount = await taskRepo.count({
      where: { family: { id: parent.family.id }, status: TaskStatus.PENDING, isRecurring: false },
    });
    if (pendingTaskCount >= MAX_PENDING_TASKS_PER_FAMILY) {
      res.status(400).json({
        error: `לא ניתן לפרסם משימה חדשה. ישנן ${MAX_PENDING_TASKS_PER_FAMILY} משימות במצב ממתין (Pending). אנא אשרו או מחקו משימות קיימות`,
      });
      return;
    }

    let taskStatus = TaskStatus.OPEN;
    let assignedChild: User | null = null;

    if (assignedToId && assignedToId.trim() !== '') {
      const childUser = await userRepo.findOne({
        where: { id: assignedToId, family: { id: parent.family.id } },
        relations: ['family'],
      });

      if (!childUser) {
        res.status(404).json({ error: 'הילד שנבחר לא נמצא במשפחה זו' });
        return;
      }

      // TaskStatus.PENDING is the equivalent of an actively-assigned task in this
      // app, so it must respect the same one-pending-task-per-child guardrail as
      // POST /:taskId/accept — otherwise a direct assignment silently gives the
      // child a second concurrent pending task.
      const hasPending = await childHasPendingTask(childUser.id);
      if (hasPending) {
        res.status(409).json({
          error: `${childUser.name} כבר מבצע/ת משימה אחרת. אפשר לשייך משימה חדשה רק אחרי שהמשימה הנוכחית תושלם.`,
        });
        return;
      }

      taskStatus = TaskStatus.PENDING;
      assignedChild = childUser;
    }

    // Reference images are compressed/uploaded after the response is sent (see
    // attachReferencePhotosInBackground) — the task row is created with only
    // its PDFs (already in R2, claimed here) and patched once images land.
    const referencePhotoFiles = (req.files as Express.Multer.File[] | undefined) ?? [];
    const familyTier = parent.family.tier ?? SubscriptionTier.FREE;
    const referencePdfKeys = await claimPdfKeysOrReject(res, pdfKeys, {
      purpose: 'reference',
      familyId: parent.family.id,
      tier: familyTier,
      imageCount: referencePhotoFiles.length,
      maxFiles: MAX_REFERENCE_PHOTOS_BY_TIER[familyTier],
      // A recurring template's files must outlive the 30-day lifecycle rule
      // on references/ — see services/referenceFiles.ts.
      finalPrefix: wantsRecurring ? recurringTemplatePrefix(parent.family.id) : taskReferencePrefix(parent.family.id),
    });
    if (!referencePdfKeys) {
      return;
    }

    const sharedFields = {
      title,
      description: description ?? '',
      basePrice: parsedBasePrice.toFixed(2),
      maxBonusPrice: parsedMaxBonusPrice.toFixed(2),
      status: taskStatus,
      family: parent.family,
      createdBy: parent,
      assignedTo: assignedChild,
      referencePhotoUrls: referencePdfKeys.length > 0 ? referencePdfKeys : null,
      useAiReview: parseAiReviewFlag(useAiReview),
    };

    // resultTask is what the parent/child actually see and get notified
    // about. For a recurring chore that's never the hidden template itself —
    // it's the first real occurrence, generated immediately so there's never
    // a gap where only an invisible config row exists (see
    // buildOccurrenceFromTemplate's docstring).
    let resultTask: Task;
    // The row that owns the reference photos (the template, for a recurring
    // chore — future occurrences copy from it) and, for a recurring chore,
    // the first occurrence that needs its own copy of them.
    let photoOwner: { taskId: string; prefix: string };
    let firstOccurrenceId: string | null = null;

    if (wantsRecurring) {
      const template = taskRepo.create({
        ...sharedFields,
        isRecurring: true,
        frequency: taskFrequency,
        lastGeneratedAt: new Date(),
        dueAt: null,
        latePenaltyAmount: parsedLatePenalty,
        deadlineDurationMinutes: parsedDeadlineDurationMinutes,
      });
      await taskRepo.save(template);

      const firstOccurrence = await buildOccurrenceFromTemplate(template);
      await taskRepo.save(firstOccurrence);
      resultTask = firstOccurrence;
      photoOwner = { taskId: template.id, prefix: recurringTemplatePrefix(parent.family.id) };
      firstOccurrenceId = firstOccurrence.id;
    } else {
      const task = taskRepo.create({
        ...sharedFields,
        isRecurring: false,
        frequency: null,
        lastGeneratedAt: null,
        dueAt: parsedDueAt,
        latePenaltyAmount: parsedLatePenalty,
        deadlineDurationMinutes: null,
      });
      await taskRepo.save(task);
      resultTask = task;
      photoOwner = { taskId: task.id, prefix: taskReferencePrefix(parent.family.id) };
    }

    if (assignedChild) {
      notifyTaskAssigned(assignedChild.id, resultTask.title, resultTask.dueAt);
    } else {
      notifyTaskOpenForClaim(parent.family.id, resultTask.title, resultTask.dueAt);
    }
    broadcastFamilyUpdate(parent.family.id);

    res.status(201).json({ task: toTaskDto(resultTask) });

    if (referencePhotoFiles.length > 0) {
      attachReferencePhotosInBackground(parent.family.id, photoOwner, referencePhotoFiles, referencePdfKeys, firstOccurrenceId);
    }
  },
);


/**
 * GET /api/tasks/open
 * Returns all open tasks for the logged-in user's family.
 */
router.get('/open', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;
  if (!user.family) {
    res.status(400).json({ error: 'You must belong to a family to view tasks' });
    return;
  }

  const taskRepo = AppDataSource.getRepository(Task);
  const tasks = await taskRepo.find({
    // isRecurring: false — a recurring template is a hidden config row, never
    // itself a real, visible task (see Task.isRecurring's docstring).
    where: { status: TaskStatus.OPEN, family: { id: user.family.id }, isRecurring: false },
    relations: ['family', 'assignedTo', 'createdBy'],
  });

  res.json({ tasks: tasks.map(toTaskDto) });
});

/**
 * GET /api/tasks/family-tasks
 * Returns all tasks for the logged-in user's family, with relations for UI grouping.
 *
 * Two lazy-evaluation triggers live here, same pattern, both checked before
 * reading the board: any due recurring template generates its next occurrence
 * (see generateDueRecurringTasks), and any task whose deadline has passed
 * unmet gets unassigned/penalized (see enforceDueDeadlines) — no cron runner,
 * no queue, just "settle anything that's due on the next read" — so the
 * result is already reflected in the very same response that noticed it.
 */
router.get('/family-tasks', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;
  if (!user.family) {
    res.status(400).json({ error: 'You must belong to a family to view tasks' });
    return;
  }

  await enforceDueDeadlines(user.family.id);
  await generateDueRecurringTasks(user.family.id);

  const taskRepo = AppDataSource.getRepository(Task);
  const tasks = await taskRepo.find({
    // isRecurring: false — a recurring template is a hidden config row, never
    // itself a real, visible task (see Task.isRecurring's docstring).
    where: { family: { id: user.family.id }, isRecurring: false },
    relations: ['assignedTo', 'submission', 'family', 'createdBy'],
    order: { createdAt: 'DESC' },
  });

  res.json({ tasks: tasks.map(toTaskDto) });
});

/**
 * GET /api/tasks/recurring-templates
 * Parent-only. Recurring templates are deliberately hidden from every other
 * task listing (see Task.isRecurring's docstring) — this is the one place a
 * parent can see, and stop (via the existing DELETE /:id), an active
 * recurring series.
 */
router.get('/recurring-templates', requireAuth, requireParent, async (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;
  if (!user.family) {
    res.status(400).json({ error: 'You must belong to a family to view tasks' });
    return;
  }

  const taskRepo = AppDataSource.getRepository(Task);
  const templates = await taskRepo.find({
    where: { family: { id: user.family.id }, isRecurring: true },
    relations: ['assignedTo'],
    order: { createdAt: 'DESC' },
  });

  res.json({
    templates: templates.map((t) => ({
      id: t.id,
      title: t.title,
      frequency: t.frequency,
      assignedTo: toPublicMember(t.assignedTo),
      basePrice: t.basePrice,
      maxBonusPrice: t.maxBonusPrice,
      deadlineDurationMinutes: t.deadlineDurationMinutes,
      latePenaltyAmount: t.latePenaltyAmount,
    })),
  });
});

/**
 * GET /api/tasks/family-members
 * Returns family members with custom stats for parents and children.
 */
router.get('/family-members', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;
  if (!user.family) {
    res.status(400).json({ error: 'You must belong to a family to view members' });
    return;
  }

  // Use the loaded family ID from the authenticated user
  const familyId = typeof user.family === 'string' ? user.family : user.family.id;
  const userRepo = AppDataSource.getRepository(User);
  const taskRepo = AppDataSource.getRepository(Task);

  // Fetch all family members safely
  const members = await userRepo.find({
    where: { family: { id: familyId } },
    relations: ['family', 'childProfile'],
    order: { name: 'ASC' },
  });

  const results = await Promise.all(
    members.map(async (m) => {
      // Safe fallback: if m.family is missing, use the logged-in user's family name
      const currentFamilyName = m.family?.familyName ?? user.family?.familyName ?? 'Our Family';

      if (m.role === UserRole.PARENT) {
        // Count tasks in the family created SPECIFICALLY by this parent.
        const totalTasksUploaded = await taskRepo.count({
          where: { family: { id: familyId }, createdBy: { id: m.id } },
        });
        
        return {
          id: m.id,
          name: m.name,
          role: m.role,
          email: m.email ?? '',
          avatarUrl: m.avatarUrl,
          familyName: currentFamilyName,
          totalTasksUploaded,
        };
      }

      // If Child: Map fields and safely convert decimal strings to numbers for the frontend
      return {
        id: m.id,
        name: m.name,
        role: m.role,
        email: m.email ?? '',
        avatarUrl: m.avatarUrl,
        familyName: currentFamilyName,
        lifetimeTasksCount: m.childProfile ? Number(m.childProfile.lifetimeTasksCount) : 0,
        balance: m.childProfile ? Number(m.childProfile.balance) : 0,
      };
    }),
  );

  res.json({ members: results });
});


/**
 * POST /api/tasks/:taskId/accept
 * Child accepts an open task in their family.
 *
 * Guardrail: child must NOT already have another task in 'pending' status.
 */
router.post(
  '/:taskId/accept',
  requireAuth,
  requireChild,
  async (req: AuthenticatedRequest, res: Response) => {
    const taskId = req.params.taskId as string;
    const child = req.user!;

    if (!child.family) {
      res.status(400).json({ error: 'You must belong to a family to accept tasks' });
      return;
    }

    const guard = await canAcceptTask(child.id);
    if (!guard.allowed) {
      res.status(409).json({ error: guard.reason });
      return;
    }

    const taskRepo = AppDataSource.getRepository(Task);
    const task = await taskRepo.findOne({
      where: { id: taskId },
      relations: ['family', 'assignedTo'],
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    if (task.family.id !== child.family.id) {
      res.status(403).json({ error: 'Task does not belong to your family' });
      return;
    }

    if (task.status !== TaskStatus.OPEN) {
      res.status(409).json({ error: 'Task is not open for acceptance' });
      return;
    }

    if (task.assignedTo && task.assignedTo.id !== child.id) {
      res.status(403).json({ error: 'המשימה כבר משויכת לצ׳אמפ אחר' });
      return;
    }

    task.status = TaskStatus.PENDING;
    task.assignedTo = child;
    await taskRepo.save(task);
    broadcastFamilyUpdate(child.family.id);

    res.json({
      task: {
        id: task.id,
        title: task.title,
        status: task.status,
        assignedToId: child.id,
      },
    });
  },
);

/**
 * POST /api/tasks/:taskId/cancel-submission
 * Child withdraws their submission and reopens the task.
 *
 * Guardrail: on a completed task, cancellation is blocked if the child
 * already has another task in 'pending' status.
 */
router.post(
  '/:taskId/cancel-submission',
  requireAuth,
  requireChild,
  async (req: AuthenticatedRequest, res: Response) => {
    const taskId = req.params.taskId as string;
    const child = req.user!;

    const taskRepo = AppDataSource.getRepository(Task);
    const submissionRepo = AppDataSource.getRepository(Submission);

    const task = await taskRepo.findOne({
      where: { id: taskId },
      relations: ['family', 'assignedTo', 'submission'],
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    if (task.assignedTo?.id !== child.id) {
      res.status(403).json({ error: 'You are not assigned to this task' });
      return;
    }

    if (child.role !== UserRole.CHILD) {
      res.status(403).json({ error: 'Only children can cancel submissions' });
      return;
    }

    const guard = await canCancelSubmission(child.id, task.status);
    if (!guard.allowed) {
      res.status(409).json({ error: guard.reason });
      return;
    }

    const submission = await submissionRepo.findOne({ where: { taskId: task.id } });
    if (!submission) {
      res.status(404).json({ error: 'No submission found for this task' });
      return;
    }

    const photoUrls = submission.photoUrls;
    await submissionRepo.remove(submission);
    // Best-effort: the submission row is already gone, so a failed delete here
    // only costs disk space and must not block the cancellation from completing.
    await deleteObjects(photoUrls);

    task.status = TaskStatus.PENDING;
    task.awardedBonus = null;
    task.finalScore = null;
    await taskRepo.save(task);
    broadcastFamilyUpdate(task.family.id);

    res.json({
      message: 'Submission cancelled',
      task: {
        id: task.id,
        status: task.status,
      },
    });
  },
);

/**
 * POST /api/tasks/:taskId/submit
 * Child submits proof photo(s), moving the task from 'pending' (first submission)
 * or 'rejected' (resubmission after corrections) to 'completed'.
 *
 * Photos are compressed and stored in R2. Each is sent to Anthropic vision for a
 * structured review (summary + recommended score + reasoning) stored on the
 * submission for the parent. A failed review is not fatal — the submission is
 * saved with aiSummary null.
 *
 * submitLimiter runs after requireChild (so it can key on the child's user id)
 * and before handlePhotoUpload (so a spammer is rejected before we parse a
 * multipart body or touch storage / the Anthropic API).
 */
router.post(
  '/:taskId/submit',
  requireAuth,
  requireChild,
  submitLimiter,
  handlePhotoUpload,
  async (req: AuthenticatedRequest, res: Response) => {
    const taskId = req.params.taskId as string;
    const child = req.user!;
    // pdfKeys: JSON array of pending R2 keys for proof PDFs the browser
    // uploaded directly (Premium) — see services/directUploads.ts.
    const { childNotes, pdfKeys } = req.body as { childNotes?: string; pdfKeys?: unknown };

    // וידוא שהועלו קבצים — תמונות בגוף הבקשה ו/או PDF שכבר הועלה ישירות
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    let pendingPdfCount: number;
    try {
      pendingPdfCount = parsePdfKeysField(pdfKeys).length;
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'רשימת קבצי ה-PDF אינה תקינה' });
      return;
    }
    if (files.length + pendingPdfCount === 0) {
      res.status(400).json({ error: 'חובה לצלם או להעלות לפחות תמונה אחת של המשימה' });
      return;
    }

    // Express 4 does not catch rejections from async handlers: an uncaught throw
    // here leaves the request hanging with no response, so the client spins
    // forever instead of showing an error. Everything below stays inside try.
    try {
      const taskRepo = AppDataSource.getRepository(Task);
      const submissionRepo = AppDataSource.getRepository(Submission);

      // The 'submission' relation is deliberately NOT loaded here. Saving a Task
      // whose one-to-one 'submission' was loaded as null, after a submission row
      // has since been inserted, makes TypeORM try to detach the old relation
      // with `UPDATE submissions SET "taskId" = NULL` — which violates the
      // not-null constraint and aborts the status update.
      const task = await taskRepo.findOne({
        where: { id: taskId },
        relations: ['family', 'assignedTo'],
      });

      if (!task) {
        res.status(404).json({ error: 'המשימה לא נמצאה' });
        return;
      }

      if (task.assignedTo?.id !== child.id) {
        res.status(403).json({ error: 'אינך משויך למשימה זו' });
        return;
      }

      const isResubmission = task.status === TaskStatus.REJECTED;
      if (task.status !== TaskStatus.PENDING && !isResubmission) {
        res.status(409).json({ error: 'ניתן לשלוח להורים רק משימה שבביצוע או שחזרה לתיקון' });
        return;
      }

      const alreadySubmitted = await submissionRepo.count({
        where: { task: { id: taskId } },
      });
      if (alreadySubmitted > 0) {
        res.status(409).json({ error: 'למשימה זו כבר הוגשה הוכחה בעבר' });
        return;
      }

      // Anti-abuse: flat cap on proof submissions per family per calendar day,
      // regardless of tier — bounds worst-case storage writes and Anthropic
      // spend from a runaway script across the whole household, not just one
      // child. Runs before any upload/AI work so a blocked request costs nothing.
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      const todaysSubmissionCount = await submissionRepo.count({
        where: {
          submittedAt: MoreThanOrEqual(startOfToday),
          task: { family: { id: task.family.id } },
        },
        relations: ['task', 'task.family'],
      });
      if (todaysSubmissionCount >= MAX_DAILY_SUBMISSIONS_PER_FAMILY) {
        res.status(400).json({
          error: `הגעתם למגבלת הגשות המשימות היומית (מקסימום ${MAX_DAILY_SUBMISSIONS_PER_FAMILY} משימות ליום למשפחה)`,
        });
        return;
      }

      // AI-review quota gate runs before any upload, so a blocked free-tier
      // submission leaves nothing to clean up. The parent may also opt a task
      // out of AI review at creation (useAiReview = false), in which case the
      // submission still goes through, just ungraded.
      const wantsAiReview = task.useAiReview;
      if (
        wantsAiReview &&
        task.family.tier === SubscriptionTier.FREE &&
        task.family.aiUsageCount >= FREE_TIER_AI_LIMIT
      ) {
        res.status(403).json({
          error: 'ניצלתם את כל בדיקות ה-AI החינמיות שלכם! 🤖 שדרגו למנוי צ׳אמפ כדי לפתוח בדיקות נוספות',
        });
        return;
      }

      const familyTier = task.family.tier ?? SubscriptionTier.FREE;
      const proofPdfKeys = await claimPdfKeysOrReject(res, pdfKeys, {
        purpose: 'submission',
        familyId: task.family.id,
        tier: familyTier,
        imageCount: files.length,
        maxFiles: MAX_EXECUTION_PHOTOS_BY_TIER[familyTier],
        finalPrefix: `submissions/${task.id}`,
      });
      if (!proofPdfKeys) {
        return;
      }

      const previousStatus = isResubmission ? TaskStatus.REJECTED : TaskStatus.PENDING;

      // The submission is recorded right away with no photos and no AI
      // review; both are filled in by processSubmissionInBackground after the
      // child already has their response. Empty photoUrls is the "still
      // processing" marker — a finished submission always has at least one
      // photo (enforced above), and runReview refuses to review one without.
      //
      // Status flip and submission insert are one atomic unit, so the child can
      // never end up with a saved submission on a task still marked 'pending'.
      const submission = await AppDataSource.transaction(async (manager) => {
        // Compare-and-set: only the caller that flips 'pending' → 'completed'
        // gets to insert, so a double-click cannot create two submissions.
        const transition = await manager
          .createQueryBuilder()
          .update(Task)
          .set({ status: TaskStatus.COMPLETED, rejectionNote: null })
          .where('id = :taskId AND status = :expected', { taskId, expected: previousStatus })
          .execute();

        if (!transition.affected) {
          return null;
        }

        const created = manager.create(Submission, {
          taskId: task.id,
          childId: child.id,
          photoUrls: [],
          aiSummary: null,
        });
        await manager.save(created);
        return created;
      });

      if (!submission) {
        await deleteObjects(proofPdfKeys);
        res.status(409).json({ error: 'המשימה כבר נשלחה להורים' });
        return;
      }

      broadcastFamilyUpdate(task.family.id);

      res.status(201).json({
        task: {
          id: task.id,
          title: task.title,
          status: TaskStatus.COMPLETED,
          basePrice: task.basePrice,
          maxBonusPrice: task.maxBonusPrice,
        },
        submission: {
          id: submission.id,
          photoUrls: [],
          aiSummary: null,
          submittedAt: submission.submittedAt,
        },
      });

      processSubmissionInBackground({
        task,
        submissionId: submission.id,
        childName: child.name,
        files,
        pdfKeys: proofPdfKeys,
        wantsAiReview,
        previousStatus,
      });
    } catch (err) {
      console.error('[tasks/submit] נכשלה שליחת המשימה להורים:', err);
      res.status(500).json({ error: 'שגיאה בשמירת ההגשה. נסו שוב בעוד רגע.' });
    }
  },
);


/**
 * POST /api/tasks/:taskId/review
 * Parent reviews a completed task — either approves it (scores + pays out) or
 * rejects it (sends it back to the child for corrections).
 *
 * Body: { action: 'approve', finalScore: 0..100 } | { action: 'reject', note: string }
 *
 * Approve payout: basePrice + (finalScore / 100) * maxBonusPrice, credited to
 * the child's ChildProfile.balance (and lifetime totals). Reject moves the task
 * to 'rejected' — never back to 'pending' — so the child's pending count stays
 * capped at one even while a rejected chore awaits rework. Both transitions run
 * as a compare-and-set on status = 'completed', so a double-click can never pay
 * out twice or reject an already-approved task.
 *
 * The local proof photos are deleted after the transaction commits (approve
 * discards them for good; reject discards them because a fresh photo is
 * required on resubmission).
 */
router.post(
  '/:taskId/review',
  requireAuth,
  requireParent,
  async (req: AuthenticatedRequest, res: Response) => {
    const taskId = req.params.taskId as string;
    const parent = req.user!;

    if (!parent.family) {
      res.status(400).json({ error: 'עליך להשתייך למשפחה כדי לבדוק משימות' });
      return;
    }

    const review = parseReviewAction(req.body);
    if ('error' in review) {
      res.status(400).json({ error: review.error });
      return;
    }

    const familyId = parent.family.id;

    try {
      const outcome = await AppDataSource.transaction((manager) =>
        runReview(manager, taskId, familyId, review),
      );

      if (!outcome.ok) {
        res.status(outcome.status).json({ error: outcome.error });
        return;
      }

      // Local cleanup runs after the transaction is committed: a failed delete
      // costs disk space and must never roll back a state change already saved.
      await deleteObjects(outcome.photoUrls);

      if (outcome.action === 'reject') {
        broadcastFamilyUpdate(familyId);
        res.json({
          task: {
            id: outcome.taskId,
            status: TaskStatus.REJECTED,
            rejectionNote: outcome.rejectionNote,
            rejectionCount: outcome.rejectionCount,
          },
        });
        return;
      }

      const profile = await AppDataSource.getRepository(ChildProfile).findOne({
        where: { id: outcome.childId },
      });

      notifyTaskApproved(outcome.childId, outcome.taskTitle, outcome.totalPayout);
      broadcastFamilyUpdate(familyId);

      res.json({
        task: {
          id: taskId,
          status: TaskStatus.APPROVED,
          finalScore: outcome.finalScore,
          awardedBonus: outcome.awardedBonus,
        },
        payout: {
          awardedBonus: outcome.awardedBonus,
          totalPayout: outcome.totalPayout,
        },
        childProfile: {
          id: outcome.childId,
          lifetimeTasksCount: profile?.lifetimeTasksCount ?? null,
          balance: profile?.balance ?? null,
        },
      });
    } catch (err) {
      console.error('[tasks/review] נכשלה בדיקת המשימה:', err);
      res.status(500).json({ error: 'שגיאה בבדיקת המשימה. נסו שוב בעוד רגע.' });
    }
  },
);


// 1. ראוט מחיקת משימה (רק להורים של אותה משפחה)
router.delete(
  '/:id',
  requireAuth,
  requireParent,
  requireFamily,
  async (req: AuthenticatedRequest, res: Response) => {
    const id = req.params.id as string;
    const parent = req.user!;

    try {
      const taskRepo = AppDataSource.getRepository(Task);

      // מוודאים שהמשימה קיימת ושייכת למשפחה של ההורה המבקש
      const task = await taskRepo.findOne({
        where: { id, family: { id: parent.family?.id } },
        relations: ['submission'],
      });

      if (!task) {
        res.status(404).json({ error: 'המשימה לא נמצאה או שאינה שייכת למשפחתך' });
        return;
      }

      // מותר למחוק משימה רק אם היא עדיין לא פורסמה/אושרה סופית (רק open, accepted או submitted)
      if (task.status === TaskStatus.APPROVED) {
        res.status(400).json({ error: 'לא ניתן למחוק משימה שכבר אושרה והועבר עליה תשלום' });
        return;
      }

      // A 'completed' or 'rejected' task still has a submission row — the DB
      // cascades that delete, but the proof photo files are ours to clean up.
      // The task's reference files go too (a recurring template's included —
      // deleting it stops the series), except any key another task row still
      // points at (older occurrences shared their template's keys).
      const photoUrls = [...(task.submission?.photoUrls ?? []), ...(await referenceKeysSafeToDelete(task))];

      await taskRepo.remove(task);
      await deleteObjects(photoUrls);
      if (parent.family) {
        broadcastFamilyUpdate(parent.family.id);
      }
      res.json({ message: 'המשימה נמחקה בהצלחה' });
    } catch (err) {
      console.error('[tasks/delete] failed:', err);
      res.status(500).json({ error: 'שגיאה במחיקת המשימה. נסו שוב בעוד רגע.' });
    }
  }
);

// 2. ראוט עדכון ועריכת משימה
router.put(
  '/:id',
  requireAuth,
  requireParent,
  requireFamily,
  async (req: AuthenticatedRequest, res: Response) => {
    const id = req.params.id as string;
    const parent = req.user!;
    const { title, description, basePrice, maxBonusPrice, assignedToId } = req.body as {
      title?: string;
      description?: string;
      basePrice?: number;
      maxBonusPrice?: number;
      assignedToId?: string | null;
    };

    try {
      const taskRepo = AppDataSource.getRepository(Task);
      const userRepo = AppDataSource.getRepository(User);

      // שליפת המשימה עם וידוא משפחה
      const task = await taskRepo.findOne({
        where: { id, family: { id: parent.family?.id } },
        relations: ['assignedTo', 'createdBy'],
      });

      if (!task) {
        res.status(404).json({ error: 'המשימה לא נמצאה' });
        return;
      }

      if (task.status === TaskStatus.APPROVED) {
        res.status(400).json({ error: 'לא ניתן לערוך משימה שכבר אושרה ונסגרה' });
        return;
      }

      // עדכון שדות טקסט אם נשלחו
      if (title && typeof title === 'string') task.title = title.trim();
      if (description !== undefined) task.description = description.trim();

      // עדכון שדות כסף (ממירים לסטרינג קבוע עם 2 ספרות אחרי הנקודה) — מאומתים
      // באותו אופן כמו ביצירת משימה: מחיר בסיס חייב להיות חיובי ממש, בונוס גג
      // מותר להיות 0 (הורה שמוותר על בונוס AI) אך לא שלילי. typeof 'number'
      // לבדו לא מספיק — NaN עובר אותו בדיקה בג'אווהסקריפט.
      if (basePrice !== undefined) {
        if (typeof basePrice !== 'number' || !Number.isFinite(basePrice) || basePrice <= 0) {
          res.status(400).json({ error: 'מחיר הבסיס חייב להיות מספר חיובי גדול מ-0' });
          return;
        }
        task.basePrice = basePrice.toFixed(2);
      }
      if (maxBonusPrice !== undefined) {
        if (typeof maxBonusPrice !== 'number' || !Number.isFinite(maxBonusPrice) || maxBonusPrice < 0) {
          res.status(400).json({ error: 'בונוס הגג לא יכול להיות שלילי' });
          return;
        }
        task.maxBonusPrice = maxBonusPrice.toFixed(2);
      }

      // לוגיקת שיוך דינמית ומורכבת
      if (assignedToId !== undefined) {
        if (assignedToId === null || assignedToId === '') {
          // אם ההורה החזיר את המשימה למצב "פתוח לכולם"
          task.assignedTo = null;
          // אם הסטטוס היה תפוס או ממתין לתיקון, מחזירים אותה לפתוח
          if (task.status === TaskStatus.PENDING || task.status === TaskStatus.REJECTED) {
            task.status = TaskStatus.OPEN;
            task.rejectionNote = null;
          }
        } else {
          // שיוך לילד חדש/אחר
          const child = await userRepo.findOne({
            where: { id: assignedToId, family: { id: parent.family?.id } }
          });
          if (!child) {
            res.status(404).json({ error: 'הילד המבוקש לא נמצא במשפחה זו' });
            return;
          }

          // אם המשימה הייתה פתוחה באוויר, היא עומדת להפוך לתפוסה עבורו — כאן
          // חייבים לאכוף את אותה הגבלה כמו בחטיפת משימה: לא לתת לילד שתי
          // משימות 'pending' בו-זמנית.
          if (task.status === TaskStatus.OPEN && child.id !== task.assignedTo?.id) {
            const hasPending = await childHasPendingTask(child.id, task.id);
            if (hasPending) {
              res.status(409).json({
                error: `${child.name} כבר מבצע/ת משימה אחרת. אפשר לשייך משימה חדשה רק אחרי שהמשימה הנוכחית תושלם.`,
              });
              return;
            }
          }

          task.assignedTo = child;
          if (task.status === TaskStatus.OPEN) {
            task.status = TaskStatus.PENDING;
          }
        }
      }

      await taskRepo.save(task);
      if (parent.family) {
        broadcastFamilyUpdate(parent.family.id);
      }
      res.json({ task: toTaskDto(task) });
    } catch (err) {
      console.error('[tasks/update] failed:', err);
      res.status(500).json({ error: 'שגיאה בעדכון המשימה. נסו שוב בעוד רגע.' });
    }
  }
);


export default router;
