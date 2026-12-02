import { PDFDocument } from 'pdf-lib';

/** What one side of a review (the parent's reference files, or the child's proof files) may send as PDFs. */
export interface PdfReviewBudget {
  pagesLeft: number;
  bytesLeft: number;
}

/** Per side, per review: generous for real worksheets, bounded so a burst of huge PDFs can't exhaust server memory. */
export const PDF_REVIEW_PAGES_PER_SIDE = 10;
export const PDF_REVIEW_BYTES_PER_SIDE = 5 * 1024 * 1024;

export function newPdfReviewBudget(): PdfReviewBudget {
  return { pagesLeft: PDF_REVIEW_PAGES_PER_SIDE, bytesLeft: PDF_REVIEW_BYTES_PER_SIDE };
}

export interface PreparedPdf {
  pdf: Buffer;
  /** Pages actually included — fewer than totalPages when the budget ran out. */
  includedPages: number;
  totalPages: number;
}

/**
 * Fits a PDF into the remaining review budget: the whole file when it fits,
 * otherwise a new PDF with only as many leading pages as the budget allows.
 * Returns null when nothing fits or pdf-lib can't open the file (corrupt,
 * password-protected) — the review then proceeds without it.
 */
export async function preparePdfForReview(pdf: Buffer, budget: PdfReviewBudget): Promise<PreparedPdf | null> {
  try {
    const source = await PDFDocument.load(pdf);
    const totalPages = source.getPageCount();
    if (totalPages === 0 || budget.pagesLeft <= 0 || budget.bytesLeft <= 0) {
      return null;
    }

    if (totalPages <= budget.pagesLeft && pdf.length <= budget.bytesLeft) {
      budget.pagesLeft -= totalPages;
      budget.bytesLeft -= pdf.length;
      return { pdf, includedPages: totalPages, totalPages };
    }

    // Too big: keep dropping trailing pages until the copy fits both limits.
    for (let pages = Math.min(totalPages, budget.pagesLeft); pages >= 1; pages--) {
      const trimmed = await PDFDocument.create();
      const copied = await trimmed.copyPages(source, Array.from({ length: pages }, (_, i) => i));
      copied.forEach((page) => trimmed.addPage(page));
      const bytes = Buffer.from(await trimmed.save());
      if (bytes.length <= budget.bytesLeft) {
        budget.pagesLeft -= pages;
        budget.bytesLeft -= bytes.length;
        return { pdf: bytes, includedPages: pages, totalPages };
      }
    }
    return null;
  } catch (err) {
    console.warn('[pdfPages] could not prepare a PDF for the AI review; skipping it:', err);
    return null;
  }
}
