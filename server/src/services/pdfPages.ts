import { PDFDocument } from 'pdf-lib';

/**
 * Returns a new one-page PDF containing only the first page of `pdf`, for the
 * AI review — a worksheet's questions are almost always on page one, and
 * sending a single page keeps the vision cost at roughly one extra image.
 * Returns null for anything pdf-lib can't open (corrupt, password-protected),
 * so the review simply proceeds without that file.
 */
export async function extractFirstPdfPage(pdf: Buffer): Promise<Buffer | null> {
  try {
    const source = await PDFDocument.load(pdf);
    if (source.getPageCount() === 0) {
      return null;
    }
    const single = await PDFDocument.create();
    const [firstPage] = await single.copyPages(source, [0]);
    single.addPage(firstPage);
    return Buffer.from(await single.save());
  } catch (err) {
    console.warn('[pdfPages] could not extract the first page of a PDF; skipping it for the AI review:', err);
    return null;
  }
}
