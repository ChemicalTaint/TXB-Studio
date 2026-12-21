import React from 'react';
import { CheckCircle2, AlertCircle, X } from 'lucide-react';

export interface ToastMessage {
  id: number;
  kind: 'ok' | 'err';
  text: string;
}

interface ToastProps {
  toast: ToastMessage | null;
  onDismiss: () => void;
}

export const Toast: React.FC<ToastProps> = ({ toast, onDismiss }) => {
  if (!toast) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-5 right-5 z-50 flex items-center gap-2.5 px-4 py-2.5 bg-surface border border-line-strong text-xs text-ink max-w-sm"
    >
      {toast.kind === 'ok' ? (
        <CheckCircle2 className="w-4 h-4 text-ok shrink-0" aria-hidden="true" />
      ) : (
        <AlertCircle className="w-4 h-4 text-err shrink-0" aria-hidden="true" />
      )}
      <span className="leading-snug">{toast.text}</span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss notification"
        className="ml-2 text-ink-dim hover:text-ink cursor-pointer"
      >
        <X className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
    </div>
  );
};
