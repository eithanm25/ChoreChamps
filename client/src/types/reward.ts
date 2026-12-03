export type RewardCategory = 'household' | 'marketplace';
export type RewardType = 'individual' | 'collaborative';
export type RewardStatus = 'active' | 'completed' | 'fulfilled' | 'archived';

export interface PublicMember {
  id: string;
  name: string;
}

export interface RewardContributionDto {
  childId: string | null;
  childName: string;
  amount: string;
  contributedAt: string;
}

/** One product from the store search (GET /api/store/search) — title, image and price exactly as the store returns them. */
export interface StoreProduct {
  productId: string;
  title: string;
  imageUrl: string;
  price: string;
  currency: string;
  originalPrice: string | null;
}

/** "₪23.99" for shekels, otherwise "23.99 USD". */
export function formatProductPrice(price: string | null, currency: string | null): string {
  if (!price) return '';
  return currency === 'ILS' || !currency ? `₪${price}` : `${price} ${currency}`;
}

/** Mirrors server/src/utils/rewardSerializers.ts's RewardDto exactly. */
export interface RewardDto {
  id: string;
  title: string;
  description: string;
  category: RewardCategory;
  type: RewardType;
  status: RewardStatus;
  targetAmount: string;
  totalContributed: string;
  remaining: string;
  progressPercent: number;
  /** Parents only (always false for children). */
  hasPurchaseLink: boolean;
  /** Parents only (always null for children): the store product's own title and current price. */
  product: { title: string; price: string | null; currency: string | null } | null;
  imageUrl: string | null;
  targetChild: PublicMember | null;
  createdBy: PublicMember | null;
  fulfilledBy: PublicMember | null;
  completedAt: string | null;
  fulfilledAt: string | null;
  createdAt: string;
  contributions: RewardContributionDto[];
}
