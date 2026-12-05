import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index } from 'typeorm';

/**
 * "This parent has already had a free trial" — one row per parent of a family
 * that got a trial (the founding parent, and every co-parent who joined it).
 * A new family gets no trial if its founding parent matches a claim
 * (services/trials.ts).
 *
 * Holds only a SHA-256 hash of the normalized email (dots/+tags removed for
 * Gmail, lower-cased), never the email itself, and is deliberately kept when
 * an account or family is deleted — that is what stops "delete and sign up
 * again for another trial". Google sign-in uses the same email, so it is
 * covered by the same hash.
 */
@Entity('trial_claims')
export class TrialClaim {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Index()
  @Column({ type: 'varchar', length: 64 })
  emailHash!: string;

  /** The family whose trial this parent was part of. */
  @Column({ type: 'uuid' })
  familyId!: string;

  @CreateDateColumn()
  createdAt!: Date;
}
