import { useState, type ReactNode } from 'react';
import { useToast } from './Toasts';
import { Icon } from './Icon';

// Botão que roda uma ação assíncrona: desabilita enquanto roda e mostra o erro num toast.
export function ActionButton({ onAction, icon, className = 'btn', label, children }: {
  onAction: () => Promise<unknown>; icon?: string; className?: string; label?: string; children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  return (
    <button
      className={className}
      disabled={busy}
      aria-label={label}
      title={label}
      onClick={async () => {
        setBusy(true);
        try { await onAction(); } catch (e: any) { toast(e.message, 'bad'); } finally { setBusy(false); }
      }}
    >
      {icon && <Icon name={icon} />}{children}
    </button>
  );
}
