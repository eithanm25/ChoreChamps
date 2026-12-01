import { randomUUID } from 'crypto';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  CopyObjectCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * Object storage for proof/reference photos, backed by Cloudflare R2 (S3 API).
 *
 * Objects are stored under unguessable UUID keys and served to browsers from a
 * PUBLIC bucket via R2_PUBLIC_BASE_URL (typically a Cloudflare custom domain like
 * https://img.chorechamps.com). Photos are short-lived by design — deleted on
 * task approval/rejection/deletion, with a bucket lifecycle rule as a backstop —
 * so a public bucket + non-enumerable keys is an acceptable trade for skipping
 * per-request URL signing. Switch to presigned GET URLs if stricter access
 * control is ever needed (that makes the serializers async).
 *
 * Falls back to a no-op stub when R2 env vars are absent, so local dev without
 * an R2 account still boots — uploads then throw a clear error at call time.
 */

const {
  R2_ACCOUNT_ID,
  R2_ACCESS_KEY_ID,
  R2_SECRET_ACCESS_KEY,
  R2_BUCKET,
  R2_PUBLIC_BASE_URL,
} = process.env;

const isConfigured = Boolean(
  R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET && R2_PUBLIC_BASE_URL,
);

if (!isConfigured) {
  console.warn('[storage] R2 is not fully configured; photo uploads will fail until it is set.');
}

const client: S3Client | null = isConfigured
  ? new S3Client({
      region: 'auto',
      endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: R2_ACCESS_KEY_ID as string,
        secretAccessKey: R2_SECRET_ACCESS_KEY as string,
      },
    })
  : null;

const PUBLIC_BASE = (R2_PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');

const EXT_BY_CONTENT_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
};

const CONTENT_TYPE_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
};

/** True for a value we produced (a bare R2 key), false for a legacy '/uploads/x' or absolute URL. */
export function isStorageKey(value: string): boolean {
  return !/^https?:\/\//i.test(value) && !value.startsWith('/uploads/');
}

/** Best-guess content type for a stored key, from its extension. */
export function contentTypeForKey(key: string): string | null {
  const ext = key.split('.').pop()?.toLowerCase() ?? '';
  return CONTENT_TYPE_BY_EXT[ext] ?? null;
}

function requireClient(): S3Client {
  if (!client) {
    throw new Error('R2 storage is not configured (missing R2_* env vars)');
  }
  return client;
}

/**
 * Upload one object under `prefix/` and return its key. `prefix` is a logical
 * folder such as 'submissions' or 'references'.
 */
export async function uploadObject(
  buffer: Buffer,
  contentType: string,
  prefix: string,
): Promise<string> {
  const ext = EXT_BY_CONTENT_TYPE[contentType] ?? 'bin';
  const key = `${prefix}/${randomUUID()}.${ext}`;
  await requireClient().send(
    new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: key,
      Body: buffer,
      ContentType: contentType,
      CacheControl: 'public, max-age=31536000, immutable',
    }),
  );
  return key;
}

/**
 * A short-lived URL the browser can PUT one object to directly, so large files
 * never pass through (or sit in the memory of) the API server. The content
 * type is part of the signature — the browser must send exactly this
 * Content-Type header or R2 rejects the upload.
 */
export async function createUploadUrl(key: string, contentType: string, expiresInSeconds: number): Promise<string> {
  return getSignedUrl(
    requireClient(),
    new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: key,
      ContentType: contentType,
      CacheControl: 'public, max-age=31536000, immutable',
    }),
    // The presigner leaves Content-Type unsigned by default, which would let the
    // URL holder store any type; signing it makes R2 reject a mismatched PUT.
    { expiresIn: expiresInSeconds, signableHeaders: new Set(['content-type']) },
  );
}

/** Size and content type of a stored object, or null if it doesn't exist. */
export async function headObject(key: string): Promise<{ size: number; contentType: string | null } | null> {
  try {
    const res = await requireClient().send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: key }));
    return { size: res.ContentLength ?? 0, contentType: res.ContentType ?? null };
  } catch (err) {
    const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status === 404) {
      return null;
    }
    throw err;
  }
}

/** Server-side copy inside the bucket — no bytes pass through this process. */
export async function copyObject(sourceKey: string, destinationKey: string): Promise<void> {
  await requireClient().send(
    new CopyObjectCommand({
      Bucket: R2_BUCKET,
      CopySource: `${R2_BUCKET}/${sourceKey}`,
      Key: destinationKey,
    }),
  );
}

/** Download one object's bytes. Used to feed stored reference photos to the AI review. */
export async function downloadObject(key: string): Promise<Buffer> {
  const res = await requireClient().send(
    new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }),
  );
  const bytes = await res.Body!.transformToByteArray();
  return Buffer.from(bytes);
}

/**
 * Delete objects by key. Best-effort: logs and swallows failures so a cleanup
 * problem never rolls back a task state change that already committed. Ignores
 * values that aren't our keys (legacy local filenames, absolute URLs).
 */
export async function deleteObjects(keys: string[]): Promise<void> {
  const realKeys = keys.filter(isStorageKey);
  if (realKeys.length === 0 || !client) {
    return;
  }
  try {
    await client.send(
      new DeleteObjectsCommand({
        Bucket: R2_BUCKET,
        Delete: { Objects: realKeys.map((Key) => ({ Key })), Quiet: true },
      }),
    );
  } catch (err) {
    console.error('[storage] failed to delete objects:', realKeys, err);
  }
}

/** Absolute, browser-loadable URL for a stored key. */
export function publicUrlForKey(key: string): string {
  return `${PUBLIC_BASE}/${key}`;
}
