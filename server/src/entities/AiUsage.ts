import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index } from 'typeorm';

/**
 * One billed Anthropic API call (services/aiCost.ts): tokens and cost in USD,
 * per family and plan — for "AI cost per family per month (median, top 10%)"
 * (scripts/aiCostReport.ts). Calls that failed after the API billed them
 * (e.g. a truncated review) are logged too, with succeeded = false.
 */
@Entity('ai_usage')
@Index(['familyId', 'createdAt'])
@Index(['createdAt'])
export class AiUsage {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', nullable: true })
  familyId!: string | null;

  /** 'task_review' | 'search_translation'. */
  @Column({ type: 'varchar', length: 32 })
  purpose!: string;

  @Column({ type: 'varchar', length: 64 })
  model!: string;

  /** The family's plan at the time of the call. */
  @Column({ type: 'varchar', length: 16, nullable: true })
  plan!: string | null;

  @Column({ type: 'int' })
  inputTokens!: number;

  @Column({ type: 'int' })
  outputTokens!: number;

  @Column({ type: 'int', default: 0 })
  cacheReadTokens!: number;

  @Column({ type: 'int', default: 0 })
  cacheWriteTokens!: number;

  @Column({ type: 'decimal', precision: 12, scale: 6 })
  costUsd!: string;

  @Column({ type: 'boolean', default: true })
  succeeded!: boolean;

  /** The reviewed task, for task_review calls. */
  @Column({ type: 'uuid', nullable: true })
  taskId!: string | null;

  @CreateDateColumn()
  createdAt!: Date;
}
