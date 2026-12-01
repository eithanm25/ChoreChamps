import { createContext } from 'react';

export interface NotificationContextValue {
  notifySuccess: (text: string) => void;
  notifyError: (text: string) => void;
}

export const NotificationContext = createContext<NotificationContextValue | null>(null);
