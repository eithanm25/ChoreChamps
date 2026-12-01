import api from '../services/api';

export type DirectUploadPurpose = 'reference' | 'submission';

export function isPdf(file: File): boolean {
  return file.type === 'application/pdf';
}

/**
 * Uploads a PDF straight to R2 (never through the API server — see
 * server/src/services/directUploads.ts) and returns the pending key to send
 * along with the task creation / submission as part of the `pdfKeys` field.
 * Server-side checks (tier, size cap) surface as the usual axios error with a
 * Hebrew `error` message; a failed PUT to R2 itself throws a plain Error.
 */
export async function uploadPdfDirect(file: File, purpose: DirectUploadPurpose): Promise<string> {
  const { data } = await api.post<{ key: string; uploadUrl: string }>('/api/uploads/pdf-url', {
    purpose,
    size: file.size,
  });

  let response: Response;
  try {
    // Plain fetch, not the `api` axios instance: R2 must not receive our auth
    // header, and the Content-Type must match exactly what the URL was signed for.
    response = await fetch(data.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf' },
      body: file,
    });
  } catch {
    throw new Error(`העלאת הקובץ "${file.name}" נכשלה — בדקו את החיבור ונסו שוב`);
  }
  if (!response.ok) {
    throw new Error(`העלאת הקובץ "${file.name}" נכשלה — נסו שוב`);
  }
  return data.key;
}

/** Uploads every PDF among `files` directly to R2; returns the remaining (non-PDF) files and the uploaded PDFs' keys. */
export async function splitAndUploadPdfs(
  files: File[],
  purpose: DirectUploadPurpose,
): Promise<{ otherFiles: File[]; pdfKeys: string[] }> {
  const pdfs = files.filter(isPdf);
  const otherFiles = files.filter((f) => !isPdf(f));
  const pdfKeys = await Promise.all(pdfs.map((f) => uploadPdfDirect(f, purpose)));
  return { otherFiles, pdfKeys };
}
