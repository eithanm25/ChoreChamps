import React, { useCallback, useMemo, useState } from 'react';
import NotificationModal, { type NotificationType } from '../components/NotificationModal';
import { NotificationContext } from './notificationContextCore';

/**
 * App-wide outcome notifications — mounted once at the root (see App.tsx).
 * Only ever one notification in state at a time: calling notifySuccess/
 * notifyError always replaces whatever is currently showing rather than
 * stacking, so the app can never pile up multiple popups for one action.
 * Reserved for genuinely important outcomes (task published, child added,
 * reward archived, ...) — not for every minor state change.
 */
export function NotificationProvider({ children }: { children: React.ReactNode }): React.ReactNode {
  const [notification, setNotification] = useState<{ type: NotificationType; text: string } | null>(null);

  const notifySuccess = useCallback((text: string) => setNotification({ type: 'success', text }), []);
  const notifyError = useCallback((text: string) => setNotification({ type: 'error', text }), []);

  const value = useMemo(() => ({ notifySuccess, notifyError }), [notifySuccess, notifyError]);

  return (
    <NotificationContext.Provider value={value}>
      {children}
      {notification && (
        <NotificationModal
          type={notification.type}
          text={notification.text}
          onClose={() => setNotification(null)}
        />
      )}
    </NotificationContext.Provider>
  );
}
