import api from './api';

export type ClientEventName = 'upgrade_screen_shown' | 'upgrade_screen_clicked' | 'checkout_opened' | 'subscription_canceled';

/** Fire-and-forget product event (POST /api/events). Never throws, never blocks the UI. */
export function trackClientEvent(name: ClientEventName, props?: Record<string, string | number | boolean>): void {
  api.post('/api/events', { name, props }).catch(() => {});
}
