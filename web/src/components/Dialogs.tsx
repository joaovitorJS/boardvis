import { useEffect, useRef, useState } from 'react';
import { AttachButton, AttachStrip, useAttachments } from './Attach';

export type Field = {
  name: string; label: string; value?: string; placeholder?: string; hint?: string;
  area?: boolean; options?: { value: string; label: string }[];
};

function useModal(onClose: () => void) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    const close = () => onClose();
    d.addEventListener('close', close);
    return () => d.removeEventListener('close', close);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return ref;
}

export function FormDialog({ title, subtitle, fields, submitLabel, onSubmit, onClose, images }: {
  title: string; subtitle?: string; fields: Field[]; submitLabel: string;
  onSubmit: (v: Record<string, string>, imageIds: string[]) => Promise<void>; onClose: () => void;
  images?: boolean;   // permite anexar prints (colar, arrastar ou escolher)
}) {
  const att = useAttachments();
  const ref = useModal(onClose);
  const [values, setValues] = useState(() => Object.fromEntries(fields.map((f) => [f.name, f.value ?? ''])));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <dialog ref={ref} className="dialog">
      <form {...(images ? att.bind : {})} onSubmit={async (e) => {
        e.preventDefault(); if (att.busy) { setError('Aguarde o envio das imagens.'); return; }
        setBusy(true); setError('');
        try { await onSubmit(values, att.ids); ref.current?.close(); } catch (er: any) { setError(er.message); } finally { setBusy(false); }
      }}>
        <div className="dh"><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
        <div className="db">
          {fields.map((f, i) => {
            const id = `d-${f.name}`;
            const common = { id, className: 'input', value: values[f.name], autoFocus: i === 0,
              onChange: (e: any) => setValues((v) => ({ ...v, [f.name]: e.target.value })) };
            return (
              <div className="field" key={f.name}>
                <label htmlFor={id}>{f.label}</label>
                {f.options ? <select {...common}>{f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
                  : f.area ? <textarea {...common} placeholder={f.placeholder} />
                  : <input {...common} placeholder={f.placeholder} autoComplete="off" spellCheck={false} />}
                {f.hint && <div className="help">{f.hint}</div>}
              </div>
            );
          })}
          {images && (
            <div className="field"><span className="lbl">Imagens</span>
              <div className={att.over ? 'composer drop' : undefined}>
                <AttachStrip a={att} />
                <div style={{ paddingTop: 8 }}><AttachButton a={att} /></div>
              </div>
              <div className="help">Prints e referências visuais: cole com Ctrl+V, arraste ou escolha. O agente as abre ao executar.</div>
            </div>
          )}
          {error && <div className="form-err" role="alert">{error}</div>}
        </div>
        <div className="df">
          <button type="button" className="btn big" onClick={() => ref.current?.close()}>Cancelar</button>
          <button type="submit" className="btn big primary" disabled={busy || att.busy}>{submitLabel}</button>
        </div>
      </form>
    </dialog>
  );
}

export function ConfirmDialog({ title, text, label, onConfirm, onClose }: {
  title: string; text: string; label: string; onConfirm: () => Promise<void>; onClose: () => void;
}) {
  const ref = useModal(onClose);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <dialog ref={ref} className="dialog">
      <form onSubmit={async (e) => {
        e.preventDefault(); setBusy(true);
        try { await onConfirm(); ref.current?.close(); } catch (er: any) { setError(er.message); setBusy(false); }
      }}>
        <div className="dh"><h2>{title}</h2><p>{text}</p></div>
        {error && <div className="db"><div className="form-err" role="alert">{error}</div></div>}
        <div className="df">
          <button type="button" className="btn big" autoFocus onClick={() => ref.current?.close()}>Cancelar</button>
          <button type="submit" className="btn big danger solid" disabled={busy}>{label}</button>
        </div>
      </form>
    </dialog>
  );
}
