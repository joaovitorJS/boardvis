import { useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { imgUrl, uploadImage, type Img } from '../lib/images';
import { Icon } from './Icon';
import { useToast } from './Toasts';

type Att = { key: string; name: string; src: string; id?: string };

/** Anexos de um campo de texto: colar (Ctrl+V), arrastar, ou escolher arquivo/foto. Envia assim que entra; `ids` são os já enviados. */
export function useAttachments(max = 6) {
  const toast = useToast();
  const [items, setItems] = useState<Att[]>([]);
  const [over, setOver] = useState(false);
  const count = useRef(0);
  const itemsRef = useRef<Att[]>([]);
  itemsRef.current = items;

  const addFiles = (files: File[]) => {
    const imgs = files.filter((f) => f.type.startsWith('image/'));
    if (!imgs.length) return;
    const room = max - itemsRef.current.length;
    if (room <= 0) { toast(`No máximo ${max} imagens por mensagem.`, 'bad'); return; }
    if (imgs.length > room) toast(`Só coube ${room}: o limite é ${max} imagens.`, 'bad');
    for (const f of imgs.slice(0, room)) {
      const key = `a${++count.current}`;
      const src = URL.createObjectURL(f);
      setItems((s) => [...s, { key, name: f.name || 'print', src }]);
      uploadImage(f)
        .then((u) => setItems((s) => s.map((i) => (i.key === key ? { ...i, id: u.id } : i))))
        .catch((e: any) => { toast(e.message, 'bad'); setItems((s) => s.filter((i) => i.key !== key)); URL.revokeObjectURL(src); });
    }
  };
  const remove = (key: string) => setItems((s) => { s.filter((i) => i.key === key).forEach((i) => URL.revokeObjectURL(i.src)); return s.filter((i) => i.key !== key); });
  const reset = () => { itemsRef.current.forEach((i) => URL.revokeObjectURL(i.src)); setItems([]); };

  const bind = {
    onPaste: (e: ClipboardEvent) => {
      const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
      if (files.length) { e.preventDefault(); addFiles(files); }   // texto colado segue o caminho normal
    },
    onDragOver: (e: DragEvent) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); setOver(true); } },
    onDragLeave: () => setOver(false),
    onDrop: (e: DragEvent) => { setOver(false); const f = [...e.dataTransfer.files]; if (f.some((x) => x.type.startsWith('image/'))) { e.preventDefault(); addFiles(f); } },
  };
  return { items, ids: items.flatMap((i) => (i.id ? [i.id] : [])), images: items.flatMap((i) => (i.id ? [{ id: i.id, name: i.name }] : [])) as Img[],
    busy: items.some((i) => !i.id), over, addFiles, remove, reset, bind };
}
export type Attachments = ReturnType<typeof useAttachments>;

export function AttachButton({ a, disabled, label = 'Anexar imagem' }: { a: Attachments; disabled?: boolean; label?: string }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className="btn icon" disabled={disabled} aria-label={label} title={`${label} (ou cole um print com Ctrl+V)`} onClick={() => input.current?.click()}><Icon name="image" /></button>
      <input ref={input} type="file" accept="image/*" multiple hidden onChange={(e) => { a.addFiles([...(e.target.files ?? [])]); e.target.value = ''; }} />
    </>
  );
}

/** Miniaturas dos anexos ainda não enviados, com botão de remover. */
export function AttachStrip({ a }: { a: Attachments }) {
  if (!a.items.length) return null;
  return (
    <div className="att-strip" role="list" aria-label="Imagens anexadas">
      {a.items.map((i) => (
        <div className={`att-th${i.id ? '' : ' up'}`} role="listitem" key={i.key}>
          <img src={i.src} alt={i.name} />
          <button type="button" className="att-x" aria-label={`Remover ${i.name}`} onClick={() => a.remove(i.key)}><Icon name="x" /></button>
        </div>
      ))}
    </div>
  );
}

/** Imagens já salvas no servidor (conversa, detalhes da tarefa). Clique abre em tamanho real. */
export function Thumbs({ images, onRemove }: { images: Img[]; onRemove?: (id: string) => void }) {
  if (!images.length) return null;
  return (
    <div className="att-strip" role="list" aria-label="Imagens anexadas">
      {images.map((i) => (
        <div className="att-th" role="listitem" key={i.id}>
          <a href={imgUrl(i.id)} target="_blank" rel="noopener noreferrer" title={`${i.name} (abrir)`}><img src={imgUrl(i.id)} alt={i.name} loading="lazy" /></a>
          {onRemove && <button type="button" className="att-x" aria-label={`Remover ${i.name}`} onClick={() => onRemove(i.id)}><Icon name="x" /></button>}
        </div>
      ))}
    </div>
  );
}
