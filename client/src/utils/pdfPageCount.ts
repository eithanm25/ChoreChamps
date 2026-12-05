/**
 * Most PDF pages one task (parent) or one submission (child) may carry in
 * total — same limit as server/src/services/directUploads.ts (MAX_PDF_PAGES),
 * which enforces it again on upload.
 */
export const MAX_PDF_PAGES = 30;

const pageCountCache = new WeakMap<File, number | null>();

/** Page count of a PDF file, read in the browser — or null if it can't be opened (corrupt). */
async function countPdfPages(file: File): Promise<number | null> {
  if (pageCountCache.has(file)) {
    return pageCountCache.get(file) ?? null;
  }
  let pages: number | null;
  try {
    // Loaded on demand: only Premium users attaching a PDF ever need it.
    const { PDFDocument } = await import('pdf-lib');
    const pdf = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true, updateMetadata: false });
    pages = pdf.getPageCount();
  } catch {
    pages = null;
  }
  pageCountCache.set(file, pages);
  return pages;
}

/**
 * Splits newly picked files into the ones that can be attached and a Hebrew
 * error message for each PDF that can't — unreadable, or one that would take
 * the PDFs' combined page count (with `alreadyAttached`) past the limit.
 * `limits` are the family's plan limits (the Free plan: 1 PDF of up to 3
 * pages); by default MAX_PDF_PAGES and any number of files. Non-PDF files
 * always pass.
 */
export async function checkPdfPageLimits(
  picked: File[],
  alreadyAttached: File[],
  limits: { maxPages?: number; maxFiles?: number } = {},
): Promise<{ accepted: File[]; errors: string[] }> {
  const maxPages = limits.maxPages ?? MAX_PDF_PAGES;
  const maxFiles = limits.maxFiles ?? Infinity;
  const freeLimit = maxPages < MAX_PDF_PAGES;
  let pagesUsed = 0;
  let filesUsed = 0;
  for (const file of alreadyAttached) {
    if (file.type === 'application/pdf') {
      pagesUsed += (await countPdfPages(file)) ?? 0;
      filesUsed++;
    }
  }

  const accepted: File[] = [];
  const errors: string[] = [];
  for (const file of picked) {
    if (file.type !== 'application/pdf') {
      accepted.push(file);
      continue;
    }
    if (filesUsed >= maxFiles) {
      errors.push(`במסלול החינמי אפשר לצרף קובץ PDF אחד — "${file.name}" לא צורף. במנוי צ׳אמפ אין הגבלה על מספר הקבצים.`);
      continue;
    }
    const pages = await countPdfPages(file);
    if (pages === null) {
      errors.push(`לא הצלחנו לקרוא את הקובץ "${file.name}" — ייתכן שהוא פגום. נסו לשמור אותו מחדש כ-PDF ולצרף שוב.`);
    } else if (pagesUsed + pages > maxPages && freeLimit) {
      errors.push(`הקובץ "${file.name}" כולל ${pages} עמודים. במסלול החינמי אפשר לצרף PDF של עד ${maxPages} עמודים — במנוי צ׳אמפ עד ${MAX_PDF_PAGES}.`);
    } else if (pagesUsed + pages > maxPages) {
      errors.push(
        pagesUsed === 0
          ? `הקובץ "${file.name}" כולל ${pages} עמודים. כדי שבדיקת ה-AI תהיה מהירה ומדויקת, אפשר לצרף עד ${MAX_PDF_PAGES} עמודים — נשמח אם תצרפו גרסה קצרה יותר.`
          : `הקובץ "${file.name}" (${pages} עמודים) לא צורף: יחד עם הקבצים שכבר צירפתם זה יותר מ-${MAX_PDF_PAGES} עמודים, וזה המקסימום שבדיקת ה-AI קוראת בכל פעם. נשמח אם תצרפו גרסה קצרה יותר.`,
      );
    } else {
      pagesUsed += pages;
      filesUsed++;
      accepted.push(file);
    }
  }
  return { accepted, errors };
}
