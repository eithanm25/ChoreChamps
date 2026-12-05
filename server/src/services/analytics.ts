import { AppDataSource } from '../data-source';
import { AnalyticsEvent } from '../entities/AnalyticsEvent';

/**
 * Product events — what drives upgrades. Stored in our own database
 * (analytics_events), never sent to a third party, never with personal data.
 *
 * Server-side events are recorded where they happen. Client-side events
 * (upgrade screens shown/clicked) come in through POST /api/events, which only
 * accepts CLIENT_EVENT_NAMES.
 */
export const EVENT_NAMES = [
  // Trial lifecycle
  'trial_started',
  'trial_denied', // a new family was not given a trial (the parent already had one)
  'trial_ended',
  // Plan limits — a moment where the upgrade screen will be offered
  'upgrade_gate_hit', // props.feature: 'recurring' | 'deadlines' | 'ai_quota' | 'pdf'
  // Upgrade screens (from the client)
  'upgrade_screen_shown', // props.feature, props.trial_days_left (in a trial)
  'upgrade_screen_clicked', // props.feature, props.interval: 'month' | 'year'
  'checkout_opened', // props.feature, props.interval
  // Subscriptions (Paddle webhook)
  'subscription_started', // props.billing
  'subscription_canceled', // props.reason (optional, from the client)
  'downgraded_to_free',
  // Feature usage per plan
  'task_created', // props: recurring, deadline, penalty, homework, aiReview
  'ai_check_used', // props.bucket: 'free' | 'trial' | 'unlimited'
  'ai_check_skipped_no_quota',
  // Admin dashboard access (userId = the admin; props.section, props.target_family)
  'admin_viewed',
  // Admin test tool: a test family's plan state was set (props.state)
  'admin_test_state_set',
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

/** Events the client may report (POST /api/events). Everything else is recorded by the server itself. */
export const CLIENT_EVENT_NAMES: readonly EventName[] = [
  'upgrade_screen_shown',
  'upgrade_screen_clicked',
  'checkout_opened',
  'subscription_canceled',
];

interface TrackInput {
  familyId?: string | null;
  userId?: string | null;
  plan?: string | null;
  props?: Record<string, string | number | boolean | null>;
}

/** Records an event in the background. Never throws and never delays the caller. */
export function trackEvent(name: EventName, input: TrackInput = {}): void {
  const repo = AppDataSource.getRepository(AnalyticsEvent);
  repo
    .save(
      repo.create({
        name,
        familyId: input.familyId ?? null,
        userId: input.userId ?? null,
        plan: input.plan ?? null,
        props: input.props ?? null,
      }),
    )
    .catch((err: unknown) => {
      console.error(`[analytics] failed to record ${name}:`, err instanceof Error ? err.message : err);
    });
}
