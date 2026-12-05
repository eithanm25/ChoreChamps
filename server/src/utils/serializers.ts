import { Task, TaskStatus } from '../entities/Task';
import { publicUrlForKey, isStorageKey } from '../services/storage';

export interface PublicMember {
  id: string;
  name: string;
}

interface MemberLike {
  id: string;
  name: string;
}

/** Strip a User entity down to {id, name} — never forward password hashes to the client. */
export function toPublicMember(user: MemberLike | null | undefined): PublicMember | null {
  if (!user) {
    return null;
  }
  return { id: user.id, name: user.name };
}

/** Turn a stored photo reference into an absolute, browser-loadable URL. */
export function toPublicPhotoUrl(ref: string): string {
  // A bare R2 object key → resolve against the public bucket domain.
  // Anything already absolute (or a legacy '/uploads/x') is passed through.
  return isStorageKey(ref) ? publicUrlForKey(ref) : ref;
}

export interface TaskDto {
  id: string;
  title: string;
  description: string;
  basePrice: string;
  maxBonusPrice: string;
  awardedBonus: string | null;
  finalScore: number | null;
  rejectionNote: string | null;
  rejectionCount: number;
  status: Task['status'];
  createdAt: Date;
  assignedTo: PublicMember | null;
  createdBy: PublicMember | null;
  /**
   * Recurring-task metadata. isRecurring is always false here — a template
   * is hidden server-side and never serialized to the client at all (see
   * Task.isRecurring's docstring). isRecurringOccurrence marks a visible
   * task as one generated from a recurring template; frequency rides along
   * purely for display on it ("🔁 כל שבוע").
   */
  isRecurring: boolean;
  isRecurringOccurrence: boolean;
  /** The parent ticked "בדיקת שיעורי בית". */
  isHomework: boolean;
  frequency: Task['frequency'];
  /** Deadline metadata — see enforceDueDeadlines. latePenaltyAmount is only meaningful alongside a non-null dueAt. */
  dueAt: Date | null;
  latePenaltyAmount: string | null;
  /**
   * The parent's reference/target photo(s) or PDF, if the task has any —
   * empty once the task is approved, since the files are deleted at that
   * point (see taskReview.ts) even though the DB column itself is left
   * populated, matching how Submission.photoUrls already behaves after approval.
   */
  referencePhotoUrls: string[];
  submission: {
    id: string;
    photoUrls: string[];
    aiSummary: Task['submission']['aiSummary'] | null;
    submittedAt: Date;
  } | null;
}

/** Convert a Task entity into the client-safe shape. Only include relations that were loaded. */
export function toTaskDto(task: Task): TaskDto {
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    basePrice: task.basePrice,
    maxBonusPrice: task.maxBonusPrice,
    awardedBonus: task.awardedBonus,
    finalScore: task.finalScore,
    rejectionNote: task.rejectionNote,
    rejectionCount: task.rejectionCount,
    status: task.status,
    createdAt: task.createdAt,
    assignedTo: toPublicMember(task.assignedTo),
    createdBy: toPublicMember(task.createdBy),
    isRecurring: task.isRecurring,
    isRecurringOccurrence: task.isRecurringOccurrence,
    isHomework: task.isHomework,
    frequency: task.frequency,
    dueAt: task.dueAt,
    latePenaltyAmount: task.latePenaltyAmount,
    referencePhotoUrls:
      task.status !== TaskStatus.APPROVED && task.referencePhotoUrls
        ? task.referencePhotoUrls.map(toPublicPhotoUrl)
        : [],
    submission: task.submission
      ? {
          id: task.submission.id,
          photoUrls: task.submission.photoUrls.map(toPublicPhotoUrl),
          aiSummary: task.submission.aiSummary,
          submittedAt: task.submission.submittedAt,
        }
      : null,
  };
}
