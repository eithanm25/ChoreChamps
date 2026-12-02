import { randomUUID } from 'crypto';
import { Brackets } from 'typeorm';
import { AppDataSource } from '../data-source';
import { Task } from '../entities/Task';
import { copyObject } from './storage';

/**
 * Where a task's reference files (the parent's photos/PDFs) live in R2.
 *
 * - `references/<familyId>/` — a normal task's files, and each recurring
 *   occurrence's OWN copy of its template's files. Short-lived: deleted when
 *   the task is approved, deleted, or expires, and the bucket's 30-day
 *   lifecycle rule on this prefix sweeps anything left behind.
 * - `recurring/<familyId>/` — a recurring template's files. They must outlive
 *   any lifecycle rule (a template keeps producing occurrences for months), so
 *   this prefix is deliberately NOT covered by a lifecycle rule; they are
 *   deleted when the template itself is deleted (or with the account).
 */
export function taskReferencePrefix(familyId: string): string {
  return `references/${familyId}`;
}

export function recurringTemplatePrefix(familyId: string): string {
  return `recurring/${familyId}`;
}

export function isRecurringTemplateKey(key: string): boolean {
  return key.startsWith('recurring/');
}

/**
 * Copies each key (R2-side, no download) to a fresh UUID key under `prefix`,
 * keeping its extension. A key that can't be copied — typically because it
 * no longer exists — is skipped and logged, so one missing file never blocks
 * creating the task it belongs to.
 */
export async function copyReferenceFiles(keys: string[], prefix: string): Promise<string[]> {
  const copies: string[] = [];
  for (const key of keys) {
    const ext = key.includes('.') ? key.slice(key.lastIndexOf('.')) : '';
    const destination = `${prefix}/${randomUUID()}${ext}`;
    try {
      await copyObject(key, destination);
      copies.push(destination);
    } catch (err) {
      console.warn(`[referenceFiles] could not copy ${key}, skipping: ${err instanceof Error ? err.name : String(err)}`);
    }
  }
  return copies;
}

/**
 * The reference keys of `task` that no OTHER task row still points at — the
 * ones safe to delete when this task is approved, deleted, or expires.
 * Occurrences created before each got its own copy share their template's
 * keys, so a blind delete would break the template and its later occurrences.
 */
export async function referenceKeysSafeToDelete(task: Pick<Task, 'id' | 'referencePhotoUrls'>): Promise<string[]> {
  const keys = task.referencePhotoUrls ?? [];
  if (keys.length === 0) {
    return [];
  }

  const others = await AppDataSource.getRepository(Task)
    .createQueryBuilder('t')
    .select('t.referencePhotoUrls')
    .where('t.id != :id', { id: task.id })
    .andWhere(
      new Brackets((qb) => {
        keys.forEach((key, i) => {
          qb.orWhere(`t."referencePhotoUrls" LIKE :k${i}`, { [`k${i}`]: `%${key}%` });
        });
      }),
    )
    .getMany();

  const stillUsed = new Set(others.flatMap((t) => t.referencePhotoUrls ?? []));
  return keys.filter((key) => !stillUsed.has(key));
}
