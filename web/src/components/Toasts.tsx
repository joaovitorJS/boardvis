import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { Icon } from './Icon';

type T = { id: number; msg: string; kind: 'ok' | 'bad'; link?: string };
type Push = (msg: string, kind?: 'ok' | 'bad', link?: string) => void;
const Ctx = createContext<Push>(() => {});
export const useToast = () => useContext(Ctx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<T[]>([]);
  const push = useCallback<Push>((msg, kind = 'ok', link) => {
    const id = Date.now() + Math.random();
    setItems((s) => [...s, { id, msg, kind, link }]);
    setTimeout(() => setItems((s) => s.filter((x) => x.id !== id)), kind === 'bad' ? 7000 : 4000);
  }, []);
  return (
    <Ctx.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`} role={t.kind === 'bad' ? 'alert' : 'status'}>
            <Icon name={t.kind === 'bad' ? 'alert' : 'check'} />
            <span>{t.msg}{t.link && <> <a href={t.link} target="_blank" rel="noopener">abrir</a></>}</span>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}
