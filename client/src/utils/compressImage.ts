// Mirrors the server's own compression target (server/src/services/imageProcessing.ts)
// so the server's re-encode is cheap and nothing visible is lost by doing it here first.
const MAX_EDGE = 1600;
const JPEG_QUALITY = 0.85;
const SKIP_BELOW_BYTES = 500 * 1024;

/**
 * Downscales a photo in the browser before upload: a 3–12 MB phone photo
 * becomes a few hundred KB, which is what actually makes uploads fast on a
 * mobile connection, keeps them under the server's per-file size limit, and
 * keeps server memory flat under load. PDFs, GIFs, already-small images, and
 * anything the browser can't decode (e.g. HEIC outside Safari) are returned
 * untouched — the server still compresses those itself.
 */
export async function compressImageForUpload(file: File): Promise<File> {
  if (!file.type.startsWith('image/') || file.type === 'image/gif' || file.size <= SKIP_BELOW_BYTES) {
    return file;
  }

  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close();
      return file;
    }
    // JPEG has no alpha — without this, transparent PNG areas turn black.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
    if (!blob || blob.size >= file.size) {
      return file;
    }
    const baseName = file.name.replace(/\.[^.]+$/, '') || 'photo';
    return new File([blob], `${baseName}.jpg`, { type: 'image/jpeg', lastModified: file.lastModified });
  } catch {
    return file;
  }
}
