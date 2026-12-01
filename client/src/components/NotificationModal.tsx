import React from 'react';

export type NotificationType = 'success' | 'error';

interface NotificationModalProps {
  type: NotificationType;
  text: string;
  onClose: () => void;
}

/**
 * The one and only outcome notification in the app — success or failure of an
 * important action (task published, child added, reward archived, ...).
 * Same dark-overlay pattern as ConfirmDialog/MediaLightbox, deliberately
 * blocking and centered so it can never be missed or scrolled past like the
 * old inline banners were. Never auto-dismisses — the parent/child must
 * actively close it with the X or the button.
 */
export default function NotificationModal({ type, text, onClose }: NotificationModalProps): React.ReactNode {
  const isSuccess = type === 'success';

  return (
    <div
      className="fixed inset-0 z-[70] bg-slate-950/80 backdrop-blur-md flex items-center justify-center p-4"
      onClick={onClose}
      role="alertdialog"
      aria-modal="true"
      dir="rtl"
    >
      <button
        type="button"
        onClick={onClose}
        title="סגירה"
        className="fixed top-4 right-4 z-[80] w-11 h-11 rounded-full bg-white text-slate-900 text-xl font-black shadow-2xl ring-2 ring-white/50 hover:scale-110 transition-transform flex items-center justify-center"
      >
        ✕
      </button>

      <div
        className="relative w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-6 flex flex-col gap-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-col items-center gap-3 text-center">
          <div
            className={[
              'flex h-14 w-14 items-center justify-center rounded-full text-3xl',
              isSuccess ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300',
            ].join(' ')}
          >
            {isSuccess ? '✅' : '⚠️'}
          </div>
          <p className="text-slate-200 text-sm font-bold leading-relaxed">{text}</p>
        </div>

        <button
          type="button"
          onClick={onClose}
          className={[
            'py-2.5 rounded-full text-white text-sm font-bold shadow-lg transition-all',
            isSuccess
              ? 'bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-600'
              : 'bg-gradient-to-r from-rose-500 to-rose-600 hover:from-rose-600',
          ].join(' ')}
        >
          סגור
        </button>
      </div>
    </div>
  );
}
