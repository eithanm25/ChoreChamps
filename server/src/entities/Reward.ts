import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  OneToMany,
  JoinColumn,
} from 'typeorm';
import { Family } from './Family';
import { User } from './User';
import { RewardContribution } from './RewardContribution';

export enum RewardCategory {
  /** Free, non-tangible perks a parent creates (screen time, choosing Friday's movie). Costs the family nothing. */
  HOUSEHOLD = 'household',
  /** Real-world products from the product store (affiliate-tracked) — how ChoreChamps monetizes. */
  MARKETPLACE = 'marketplace',
}

export enum RewardType {
  /** Targeted at exactly one child — a fixed-price purchase. */
  INDIVIDUAL = 'individual',
  /** Visible to every child in the family — a crowdfunded group goal. */
  COLLABORATIVE = 'collaborative',
}

export enum RewardStatus {
  /** Open for contributions/purchase. */
  ACTIVE = 'active',
  /** Fully funded — cumulative contributions reached targetAmount. Frozen from further contributions. */
  COMPLETED = 'completed',
  /** A parent confirmed the real-world reward was actually handed over. */
  FULFILLED = 'fulfilled',
  /** Cancelled by a parent. Any contributed coins are refunded (see rewardStore.archiveReward). */
  ARCHIVED = 'archived',
}

/**
 * A catalog entry in the family rewards store.
 *
 * Individual and collaborative rewards share one funding mechanism (see
 * RewardContribution and services/rewardStore.ts): an individual "purchase"
 * is just a single contribution equal to the full targetAmount, made only by
 * the reward's targetChild. A collaborative reward accepts many partial
 * contributions from any child in the family, each choosing their own
 * amount. Both flip to 'completed' via the exact same atomic compare-and-set
 * the instant cumulative contributions reach targetAmount — there is only
 * one completion code path in this app, so the two reward types can never
 * drift into inconsistent behavior.
 */
@Entity('rewards')
export class Reward {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  familyId!: string;

  @ManyToOne(() => Family)
  @JoinColumn({ name: 'familyId' })
  family!: Family;

  @Column({ type: 'varchar', length: 255 })
  title!: string;

  @Column({ type: 'text' })
  description!: string;

  @Column({ type: 'enum', enum: RewardCategory })
  category!: RewardCategory;

  @Column({ type: 'enum', enum: RewardType })
  type!: RewardType;

  /** ChoreCoins needed to fully fund this reward — a fixed price for individual rewards, a crowdfunding target for collaborative ones. */
  @Column({ type: 'decimal', precision: 10, scale: 2 })
  targetAmount!: string;

  /**
   * Purchase link. For a store product (productId set) this is the tracking
   * link AliExpress generated, cached here and regenerated when older than
   * AFFILIATE_LINK_MAX_AGE (see routes/store.routes.ts); it is only ever
   * handed to a parent. Rewards created before the real store hold a plain
   * search link here instead.
   */
  @Column({ type: 'varchar', length: 1024, nullable: true })
  affiliateUrl!: string | null;

  /** When affiliateUrl was generated — store products only. */
  @Column({ type: 'timestamp', nullable: true })
  affiliateUrlCreatedAt!: Date | null;

  /** Product image (hotlinked from the store, never copied) — marketplace rewards only. */
  @Column({ type: 'varchar', length: 1024, nullable: true })
  imageUrl!: string | null;

  /**
   * Store product snapshot — set when the reward was created from the real
   * product store, refreshed from the store at most once a day
   * (services/storeProducts.ts). Null on household rewards and on rewards
   * created before the real store existed. Deleted with purgeStoreData().
   */
  @Column({ type: 'varchar', length: 32, nullable: true })
  productId!: string | null;

  /** The product's title exactly as the store returns it — shown next to the parent's own reward name. */
  @Column({ type: 'text', nullable: true })
  productTitle!: string | null;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  productPrice!: string | null;

  @Column({ type: 'varchar', length: 8, nullable: true })
  productCurrency!: string | null;

  @Column({ type: 'timestamp', nullable: true })
  productSyncedAt!: Date | null;

  /** The product's price when the reward was created — the baseline for price-drop alerts (services/rewardAlerts.ts). */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  productBasePrice!: string | null;

  /** The price in the last price-drop alert sent to parents, and when. */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  priceAlertPrice!: string | null;

  @Column({ type: 'timestamp', nullable: true })
  priceAlertSentAt!: Date | null;

  /** Last time a parent opened the purchase link (pressed the buy button). */
  @Column({ type: 'timestamp', nullable: true })
  purchaseLinkOpenedAt!: Date | null;

  /** When the one "still waiting to be ordered" reminder was sent (store rewards only). */
  @Column({ type: 'timestamp', nullable: true })
  purchaseReminderSentAt!: Date | null;

  /** The one child this reward is for — individual rewards only. Always null for collaborative (visible to every child). */
  @Column({ type: 'uuid', nullable: true })
  targetChildId!: string | null;

  /**
   * Cascades: an individual reward with no target child left doesn't mean
   * anything, so it (and its single contribution row, via RewardContribution's
   * own cascade) is removed along with the child. Never applies to
   * collaborative rewards, whose targetChildId is always null.
   */
  @ManyToOne(() => User, { nullable: true, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'targetChildId' })
  targetChild!: User | null;

  /** The parent who added this reward to the catalog. */
  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'createdById' })
  createdBy!: User | null;

  @Column({ type: 'enum', enum: RewardStatus, default: RewardStatus.ACTIVE })
  status!: RewardStatus;

  @Column({ type: 'timestamp', nullable: true })
  completedAt!: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  fulfilledAt!: Date | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'fulfilledById' })
  fulfilledBy!: User | null;

  @CreateDateColumn()
  createdAt!: Date;

  @OneToMany(() => RewardContribution, (contribution) => contribution.reward)
  contributions!: RewardContribution[];
}
