import React from 'react';
import { UPGRADE_BENEFITS, openUpgrade, type UpgradeFeature } from '../utils/upgrade';

interface LockedFeatureProps {
  feature: UpgradeFeature;
  /** Label of the control that is locked (defaults to the feature's title). */
  label?: string;
  /** Compact one-line variant, for inside an existing section. */
  compact?: boolean;
}

/**
 * A control the family's plan doesn't include: shows the benefit in Hebrew
 * and opens the shared upgrade screen. Rendered instead of the real control,
 * so nothing can be ticked and then refused by the server.
 */
export default function LockedFeature({ feature, label, compact = false }: LockedFeatureProps): React.ReactNode {
  const benefit = UPGRADE_BENEFITS[feature];
  if (compact) {
    return (
      <button
        type="button"
        onClick={() => openUpgrade(feature)}
        className="self-start text-[11px] font-bold text-amber-300 hover:text-amber-200 transition-colors"
      >
        🔒 {label ?? benefit.title} — במנוי צ׳אמפ ←
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={() => openUpgrade(feature)}
      className="w-full text-right flex flex-col gap-1 p-3 rounded-xl border border-dashed border-amber-400/30 bg-amber-500/5 hover:bg-amber-500/10 transition-all"
    >
      <span className="flex items-center justify-between gap-2">
        <span className="text-slate-200 text-sm font-bold flex items-center gap-1.5">
          <span aria-hidden>🔒</span>
          <span aria-hidden>{benefit.icon}</span> {label ?? benefit.title}
        </span>
        <span className="shrink-0 text-[11px] font-black text-amber-300">שדרוג ←</span>
      </span>
      <span className="text-[11px] text-slate-400 leading-relaxed">{benefit.benefit}</span>
    </button>
  );
}
