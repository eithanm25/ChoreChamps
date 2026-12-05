/**
 * The shared upgrade screen: every locked control (and any 403 from the
 * server that carries `upgrade: <feature>`) calls openUpgrade(feature). The
 * parent dashboard listens and opens SubscriptionPage with that feature's
 * benefit at the top. The child dashboard doesn't listen — children never see
 * an upgrade screen.
 */
export type UpgradeFeature = 'recurring' | 'deadlines' | 'ai_quota' | 'pdf' | 'trial_ending' | 'general';

export interface UpgradeBenefit {
  icon: string;
  title: string;
  benefit: string;
}

export const UPGRADE_BENEFITS: Record<UpgradeFeature, UpgradeBenefit> = {
  recurring: {
    icon: '🔁',
    title: 'משימות חוזרות',
    benefit: 'המשימה תתפרסם אוטומטית כל יום, שבוע או חודש — בלי שתצטרכו לזכור לפרסם אותה מחדש.',
  },
  deadlines: {
    icon: '⏰',
    title: 'זמן יעד, תזכורות וקנס איחור',
    benefit: 'הילדים מקבלים תזכורת לפני שהזמן נגמר, והקנס מופעל אוטומטית אם לא הספיקו — בלי ויכוחים.',
  },
  ai_quota: {
    icon: '🤖',
    title: 'בדיקות AI ללא הגבלה',
    benefit: 'כל הגשה נבדקת אוטומטית מול תמונת הייחוס, עם סיכום וציון מומלץ — אתם רק מאשרים בקליק.',
  },
  pdf: {
    icon: '📄',
    title: 'דפי עבודה ומבחנים ב-PDF',
    benefit: 'צרפו דף עבודה של עד 30 עמודים — ה-AI קורא ובודק כל עמוד.',
  },
  trial_ending: {
    icon: '⏳',
    title: 'תקופת הניסיון מסתיימת בקרוב',
    benefit: 'אחרי הניסיון המשימות החוזרות יושהו, לא יהיו זמני יעד וקנסות חדשים, ובדיקות ה-AI יוגבלו. שדרגו כדי להמשיך בלי הפסקה.',
  },
  general: {
    icon: '🚀',
    title: 'מנוי צ׳אמפ',
    benefit: 'משימות חוזרות, זמני יעד ותזכורות, בדיקות AI ללא הגבלה ודפי עבודה ב-PDF.',
  },
};

const OPEN_EVENT = 'cc:open-upgrade';

export function isUpgradeFeature(value: unknown): value is UpgradeFeature {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(UPGRADE_BENEFITS, value);
}

export function openUpgrade(feature: UpgradeFeature = 'general'): void {
  window.dispatchEvent(new CustomEvent<UpgradeFeature>(OPEN_EVENT, { detail: feature }));
}

/** For the 403 interceptor: opens the screen if the server named a known locked feature. */
export function openUpgradeFromServer(feature: unknown): void {
  if (isUpgradeFeature(feature)) openUpgrade(feature);
}

/** Subscribes to openUpgrade() calls; returns the unsubscribe function. */
export function onOpenUpgrade(handler: (feature: UpgradeFeature) => void): () => void {
  const listener = (e: Event) => {
    const detail = (e as CustomEvent<unknown>).detail;
    handler(isUpgradeFeature(detail) ? detail : 'general');
  };
  window.addEventListener(OPEN_EVENT, listener);
  return () => window.removeEventListener(OPEN_EVENT, listener);
}

/** Banner from day 10 of a 14-day trial (5 days left, counting today). Same as the server's FIRST_NOTICE_DAYS_LEFT. */
export const TRIAL_BANNER_DAYS_LEFT = 5;

/** "נשארו 5 ימים לתקופת הניסיון" / "...מסתיימת מחר" / "...מסתיימת היום". */
export function trialDaysLeftLabel(daysLeft: number): string {
  if (daysLeft <= 1) return 'תקופת הניסיון מסתיימת היום';
  if (daysLeft === 2) return 'תקופת הניסיון מסתיימת מחר';
  return `נשארו ${daysLeft} ימים לתקופת הניסיון`;
}

/** Days left in a trial, counting today (rounded up), or null when not in a trial. */
export function trialDaysLeft(trialEndsAt: string | null | undefined, now = Date.now()): number | null {
  if (!trialEndsAt) return null;
  const ms = new Date(trialEndsAt).getTime() - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.ceil(ms / 86_400_000);
}
