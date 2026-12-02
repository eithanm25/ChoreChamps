/** Same limit as server/src/services/directUploads.ts (MAX_PDF_PAGES), which enforces it again on upload. */
export const MAX_PDF_PAGES = 30;

/** Page count of a PDF file, read in the browser — or null if it can't be opened (corrupt). */
async function countPdfPages(file: File): Promise<number | null> {
  try {
    // Loaded on demand: only Premium users attaching a PDF ever need it.
    const { PDFDocument } = await import('pdf-lib');
    const pdf = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true, updateMetadata: false });
    return pdf.getPageCount();
  } catch {
    return null;
  }
}

/**
 * Splits picked files into the ones that can be attached and a Hebrew error
 * message for each PDF that can't — too long for the AI review, or unreadable.
 * Non-PDF files always pass.
 */
export async function checkPdfPageLimits(files: File[]): Promise<{ accepted: File[]; errors: string[] }> {
  const accepted: File[] = [];
  const errors: string[] = [];
  for (const file of files) {
    if (file.type !== 'application/pdf') {
      accepted.push(file);
      continue;
    }
    const pages = await countPdfPages(file);
    if (pages === null) {
      errors.push(`לא הצלחנו לקרוא את הקובץ "${file.name}" — ייתכן שהוא פגום. נסו לשמור אותו מחדש כ-PDF ולצרף שוב.`);
    } else if (pages > MAX_PDF_PAGES) {
      errors.push(
        `הקובץ "${file.name}" כולל ${pages} עמודים. כדי שבדיקת ה-AI תהיה מהירה ומדויקת, אפשר לצרף קבצי PDF של עד ${MAX_PDF_PAGES} עמודים — נשמח אם תצרפו גרסה קצרה יותר.`,
      );
    } else {
      accepted.push(file);
    }
  }
  return { accepted, errors };
}
