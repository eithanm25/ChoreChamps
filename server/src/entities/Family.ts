import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  OneToMany,
} from 'typeorm';
import { User } from './User';
import { Task } from './Task';

/**
 * Freemium plan for a household. Gates AI review quota and upload
 * constraints — the wallet ledger is available on every tier, FREE included.
 * A single paid PREMIUM tier (billed monthly or annually, see paddle.ts) —
 * there used to be a second, pricier ACADEMY tier; it was folded into
 * PREMIUM when the product moved to one unified paid plan.
 */
export enum SubscriptionTier {
  FREE = 'free',
  PREMIUM = 'premium',
}

/**
 * A household grouping parents and children under shared chores and allowance rules.
 *
 * Invite codes let additional parents or children join without email-based signup.
 * Codes are generated when the founding parent creates the family.
 */
@Entity('families')
export class Family {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 255 })
  familyName!: string;

  /** Freemium plan. FREE by default; PREMIUM unlocks unlimited AI review and higher upload limits. The wallet ledger is unlocked on every tier. */
  @Column({ type: 'enum', enum: SubscriptionTier, default: SubscriptionTier.FREE })
  tier!: SubscriptionTier;

  /**
   * Total AI reviews ever completed for this household, on any plan — for
   * visibility only. The allowances themselves are counted in freeAiUsed and
   * trialAiUsed (see services/plans.ts).
   */
  @Column({ type: 'int', default: 0 })
  aiUsageCount!: number;

  /**
   * AI checks used while on the FREE plan (FREE_AI_CHECKS lifetime, see
   * services/plans.ts). Separate from the trial's allowance, so a family
   * still has its free checks after the trial.
   */
  @Column({ type: 'int', default: 0 })
  freeAiUsed!: number;

  /** AI checks used during the trial (TRIAL_AI_CHECKS for the whole trial). */
  @Column({ type: 'int', default: 0 })
  trialAiUsed!: number;

  /** PDF uploads used while on the FREE plan (FREE_PDF_UPLOADS lifetime). */
  @Column({ type: 'int', default: 0 })
  freePdfUsed!: number;

  /** Free trial window (services/trials.ts). Null = never had a trial. Premium features apply while now < trialEndsAt. */
  @Column({ type: 'timestamp', nullable: true })
  trialStartedAt!: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  trialEndsAt!: Date | null;

  /** How the trial was granted: 'signup' | 'launch' | 'referral' | 'test' (admin test tool). */
  @Column({ type: 'varchar', length: 16, nullable: true })
  trialSource!: string | null;

  /**
   * Trial notices already handled (services/trialLifecycle.ts): 0 none,
   * 1 = "4 days left" push sent (day 10 of 14), 2 = "ends tomorrow" push
   * sent (day 13), 3 = trial ended (trial_ended event recorded).
   */
  @Column({ type: 'smallint', default: 0 })
  trialNoticeStage!: number;

  /** Unique code for inviting additional co-parents. */
  @Column({ type: 'varchar', length: 32, unique: true, nullable: true })
  parentInviteCode!: string | null;

  /** Unique code for inviting children to the household. */
  @Column({ type: 'varchar', length: 32, unique: true, nullable: true })
  childInviteCode!: string | null;

  /**
   * Human-memorable 6-digit household code used for device-agnostic login: any
   * family member can log in from any device with familyCode + their name +
   * their password/PIN, with no UUID or saved link required. Generated once at
   * family creation (see services/familyCode.ts) with a DB-backed uniqueness retry.
   */
  @Column({ type: 'varchar', length: 6, unique: true, nullable: true })
  familyCode!: string | null;

  /** Paddle's customer id for this household's billing profile — captured by the webhook the first time a subscription is created. Required to open a Customer Portal session (self-service cancel/payment-method update); null until the family's first purchase. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  paddleCustomerId!: string | null;

  /** The family's current active Paddle subscription id. Cleared (null) on cancel/pause so a stale id is never handed to the Customer Portal. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  paddleSubscriptionId!: string | null;

  @CreateDateColumn()
  createdAt!: Date;

  /** All members (parents and children) belonging to this household. */
  @OneToMany(() => User, (user) => user.family)
  members!: User[];

  /** Chores scoped to this household. */
  @OneToMany(() => Task, (task) => task.family)
  tasks!: Task[];
}
