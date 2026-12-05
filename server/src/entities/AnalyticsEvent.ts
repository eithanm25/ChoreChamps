import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index } from 'typeorm';

/**
 * One product-analytics event (services/analytics.ts) — what drives upgrades:
 * trial started/ended, upgrade screens shown/clicked, plan limits hit,
 * feature usage per plan, subscriptions started/cancelled.
 *
 * Kept in our own database on purpose (no third-party analytics in a kids'
 * app). Never holds personal data: no names, emails or free text — only IDs,
 * the plan at the time, and small structured props.
 */
@Entity('analytics_events')
@Index(['name', 'createdAt'])
@Index(['familyId', 'createdAt'])
export class AnalyticsEvent {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** e.g. 'trial_started', 'upgrade_gate_hit', 'ai_check_used' — see EVENT_NAMES in services/analytics.ts. */
  @Column({ type: 'varchar', length: 64 })
  name!: string;

  @Column({ type: 'uuid', nullable: true })
  familyId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  userId!: string | null;

  /** The family's plan when the event happened: 'free' | 'trial' | 'premium'. */
  @Column({ type: 'varchar', length: 16, nullable: true })
  plan!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  props!: Record<string, unknown> | null;

  @CreateDateColumn()
  createdAt!: Date;
}
