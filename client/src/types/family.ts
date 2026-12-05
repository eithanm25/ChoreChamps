import { MAX_PDF_PAGES } from '../utils/pdfPageCount';

/**
 * A single paid PREMIUM tier, billed monthly or annually (see
 * data/subscriptionPlans.ts) — there used to be a second, pricier ACADEMY
 * tier; it was folded into PREMIUM when the product moved to one unified
 * paid plan.
 */
export type SubscriptionTier = 'free' | 'premium';

/** Mirrors GET /api/family/me's response shape. */
export interface FamilyInfo {
  id: string;
  familyName: string;
  familyCode: string | null;
  parentInviteCode?: string;
  tier: SubscriptionTier;
  aiUsageCount: number;
  /** null means unlimited (PREMIUM) — only FREE carries a real cap here. */
  aiUsagesRemaining: number | null;
  /** Effective plan: 'trial' while a trial runs (counts as Premium for limits). */
  plan?: FamilyPlan;
  trialEndsAt?: string | null;
  entitlements?: FamilyEntitlements;
}

export type FamilyPlan = 'free' | 'trial' | 'premium';

/** Mirrors server/src/services/plans.ts's Entitlements (what the family may use right now). */
export interface FamilyEntitlements {
  recurringTasks: boolean;
  deadlines: boolean;
  latePenalties: boolean;
  pdfUploads: boolean;
  pdfMaxPages: number;
  maxReferenceFiles: number;
  maxExecutionFiles: number;
}

/** Upload limits for the family — the server's entitlements when present, else the tier tables. */
export function uploadLimitsFor(info: FamilyInfo | null): {
  maxReference: number;
  maxExecution: number;
  pdf: boolean;
  /** Page/file limits for checkPdfPageLimits — the Free plan's single short PDF; empty = the normal limits. */
  pdfLimits: { maxPages?: number; maxFiles?: number };
} {
  const tier = info?.tier ?? 'free';
  const e = info?.entitlements;
  const freePdf = !!e && e.pdfUploads && e.pdfMaxPages < MAX_PDF_PAGES;
  return {
    maxReference: e?.maxReferenceFiles ?? MAX_REFERENCE_PHOTOS_BY_TIER[tier],
    maxExecution: e?.maxExecutionFiles ?? MAX_EXECUTION_PHOTOS_BY_TIER[tier],
    pdf: e?.pdfUploads ?? tierAllowsPdfUploads(tier),
    pdfLimits: freePdf ? { maxPages: e.pdfMaxPages, maxFiles: 1 } : {},
  };
}

/** Mirrors server/src/utils/subscriptionLimits.ts's MAX_EXECUTION_PHOTOS_BY_TIER. */
export const MAX_EXECUTION_PHOTOS_BY_TIER: Record<SubscriptionTier, number> = {
  free: 3,
  premium: 20,
};

/** Mirrors server/src/utils/subscriptionLimits.ts's MAX_REFERENCE_PHOTOS_BY_TIER. */
export const MAX_REFERENCE_PHOTOS_BY_TIER: Record<SubscriptionTier, number> = {
  free: 1,
  premium: 10,
};

/** Only PREMIUM may attach PDF proof (multi-page worksheets/booklets) alongside images. */
export function tierAllowsPdfUploads(tier: SubscriptionTier): boolean {
  return tier === 'premium';
}

// The wallet (sibling transfers, parent adjustments) is available on every
// tier, FREE included — there is no tierAllowsWallet gate any more.
