import { useEffect, useRef } from 'react';

/**
 * Full-screen layers (like the product store page) that the phone's back
 * button/gesture closes instead of leaving the dashboard.
 *
 * While a layer is open it owns one browser-history entry marked with its
 * depth (1 = first layer, 2 = a layer opened on top of it, ...). Going back
 * lands on an entry with a lower depth, and every layer deeper than that
 * closes. The URL never changes, so the router doesn't notice.
 */
interface LayerState {
  overlayDepth?: number;
}

function currentDepth(): number {
  return (window.history.state as LayerState | null)?.overlayDepth ?? 0;
}

export function useHistoryLayer(open: boolean, depth: number, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    // Skip if this layer's entry is already on top (React StrictMode runs effects twice in dev).
    if (currentDepth() !== depth) {
      window.history.pushState({ ...(window.history.state as object | null), overlayDepth: depth }, '');
    }
    const handlePopState = () => {
      if (currentDepth() < depth) onCloseRef.current();
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [open, depth]);
}

/**
 * Closes every layer deeper than `keepDepth` by going back in history (so the
 * back button and on-screen buttons behave the same). closeLayersAbove(0)
 * closes all of them.
 */
export function closeLayersAbove(keepDepth: number): void {
  const steps = currentDepth() - keepDepth;
  if (steps > 0) window.history.go(-steps);
}
