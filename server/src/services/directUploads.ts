import { randomUUID } from 'crypto';
import { PDFDocument } from 'pdf-lib';
import { copyObject, createUploadUrl, deleteObjects, downloadObject, headObject } from './storage';

/**
 * Direct-to-R2 uploads for PDFs (Premium worksheets/tests, either as a task's
 * reference file or as a child's proof). PDFs can't be compressed, so routing
 * them through the API server would mean holding up to MAX_DIRECT_PDF_BYTES in
 * memory per request — a burst of those is what would knock over a small
 * instance. Instead:
 *
 *   1. The browser asks for a presigned URL (POST /api/uploads/pdf-url) and
 *      PUTs the file straight to R2 under pending/<purpose>/<familyId>/.
 *   2. It sends the returned key along with the task creation / submission.
 *   3. claimPendingPdfs() verifies the object (right family, right type, size
 *      cap, page cap) and copies it R2-side into its permanent prefix.
 *
 * Anything uploaded but never claimed (tab closed, form abandoned) stays under
 * pending/ — an R2 lifecycle rule on that prefix deletes it after a day.
 */

export const MAX_DIRECT_PDF_BYTES = 20 * 1024 * 1024;

/**
 * Most PDF pages one task (parent side) or one submission (child side) may
 * carry in total, across all its PDFs — the AI review reads every page, and
 * each page costs review time and tokens; nearly every real worksheet is far
 * shorter. The browser checks this before uploading
 * (client/src/utils/pdfPageCount.ts, same number); this server check is the
 * backstop for a client that skipped it.
 */
export const MAX_PDF_PAGES = 30;

/**
 * The page check downloads the whole PDF for a moment — cap how many run at
 * once so a burst of large uploads can't spike memory on a small instance.
 */
const MAX_CONCURRENT_PAGE_CHECKS = 2;
let activePageChecks = 0;
const pageCheckWaiters: Array<() => void> = [];

async function withPageCheckSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activePageChecks >= MAX_CONCURRENT_PAGE_CHECKS) {
    await new Promise<void>((resolve) => pageCheckWaiters.push(resolve));
  }
  activePageChecks += 1;
  try {
    return await fn();
  } finally {
    activePageChecks -= 1;
    pageCheckWaiters.shift()?.();
  }
}

/** Page count of a stored PDF, or null if pdf-lib can't open it. */
async function countPdfPages(key: string): Promise<number | null> {
  return withPageCheckSlot(async () => {
    try {
      const pdf = await PDFDocument.load(await downloadObject(key), { ignoreEncryption: true, updateMetadata: false });
      return pdf.getPageCount();
    } catch {
      return null;
    }
  });
}

const UPLOAD_URL_TTL_SECONDS = 10 * 60;
const PDF_CONTENT_TYPE = 'application/pdf';
const UUID_PDF = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/;

export type DirectUploadPurpose = 'reference' | 'submission';

export class DirectUploadError extends Error {}

function pendingPrefix(purpose: DirectUploadPurpose, familyId: string): string {
  return `pending/${purpose}/${familyId}/`;
}

export async function createPendingPdfUpload(
  purpose: DirectUploadPurpose,
  familyId: string,
): Promise<{ key: string; uploadUrl: string }> {
  const key = `${pendingPrefix(purpose, familyId)}${randomUUID()}.pdf`;
  const uploadUrl = await createUploadUrl(key, PDF_CONTENT_TYPE, UPLOAD_URL_TTL_SECONDS);
  return { key, uploadUrl };
}

/** The `pdfKeys` multipart field is a JSON array of pending keys; anything else is rejected. */
export function parsePdfKeysField(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === '') {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw new DirectUploadError('רשימת קבצי ה-PDF אינה תקינה');
  }
  if (!Array.isArray(parsed) || !parsed.every((k) => typeof k === 'string')) {
    throw new DirectUploadError('רשימת קבצי ה-PDF אינה תקינה');
  }
  return parsed;
}

/**
 * Verifies each pending PDF and copies it to `${finalPrefix}/<uuid>.pdf`.
 * All-or-nothing: if any key is invalid or a copy fails, every copy already
 * made is deleted and a DirectUploadError is thrown. Returns the permanent keys.
 * `maxPages` is the family's plan limit (MAX_PDF_PAGES, or fewer on Free).
 */
export async function claimPendingPdfs(
  keys: string[],
  purpose: DirectUploadPurpose,
  familyId: string,
  finalPrefix: string,
  maxPages: number = MAX_PDF_PAGES,
): Promise<string[]> {
  const prefix = pendingPrefix(purpose, familyId);
  const claimed: string[] = [];
  let totalPages = 0;

  try {
    for (const key of keys) {
      const fileName = key.startsWith(prefix) ? key.slice(prefix.length) : '';
      if (!UUID_PDF.test(fileName)) {
        throw new DirectUploadError('קובץ PDF לא תקין');
      }

      const meta = await headObject(key);
      if (!meta) {
        throw new DirectUploadError('קובץ ה-PDF לא הועלה במלואו — נסו לצרף אותו שוב');
      }
      if (meta.contentType !== PDF_CONTENT_TYPE) {
        throw new DirectUploadError('רק קבצי PDF ניתנים להעלאה בדרך זו');
      }
      if (meta.size > MAX_DIRECT_PDF_BYTES) {
        throw new DirectUploadError(`כל קובץ PDF חייב להיות עד ${MAX_DIRECT_PDF_BYTES / (1024 * 1024)}MB`);
      }

      const pages = await countPdfPages(key);
      if (pages === null) {
        throw new DirectUploadError('לא הצלחנו לקרוא את קובץ ה-PDF — ייתכן שהוא פגום. נסו לשמור אותו מחדש כ-PDF ולצרף שוב');
      }
      totalPages += pages;
      if (totalPages > maxPages) {
        throw new DirectUploadError(
          maxPages < MAX_PDF_PAGES
            ? `קובץ ה-PDF כולל ${totalPages} עמודים. במסלול החינמי אפשר לצרף PDF של עד ${maxPages} עמודים — במנוי צ׳אמפ עד ${MAX_PDF_PAGES}`
            : `קבצי ה-PDF כוללים יחד ${totalPages} עמודים או יותר. כדי שבדיקת ה-AI תהיה מהירה ומדויקת, אפשר לצרף עד ${MAX_PDF_PAGES} עמודים בסך הכל`,
        );
      }

      const finalKey = `${finalPrefix}/${fileName}`;
      await copyObject(key, finalKey);
      claimed.push(finalKey);
    }
  } catch (err) {
    await deleteObjects(claimed);
    throw err;
  }

  await deleteObjects(keys);
  return claimed;
}
