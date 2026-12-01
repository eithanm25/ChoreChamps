import { useContext } from 'react';
import { NotificationContext, type NotificationContextValue } from '../contexts/notificationContextCore';

export function useNotify(): NotificationContextValue {
  const ctx = useContext(NotificationContext);
  if (!ctx) {
    throw new Error('useNotify must be used within a NotificationProvider');
  }
  return ctx;
}
