export type Img = { id: string; name: string };

const MAX_EDGE = 2000;           // prints de tela retina passam disso sem ganho: o modelo reduz de qualquer jeito
const KEEP_BELOW = 4 * 1024 * 1024;

const toBlob = (cv: HTMLCanvasElement, type: string, q?: number) => new Promise<Blob | null>((r) => cv.toBlob(r, type, q));

/** Reduz prints muito grandes antes de enviar (mais rápido no celular e menos tokens). Falhando, manda o original. */
export async function prepareImage(file: File): Promise<Blob> {
  if (file.type === 'image/gif' || typeof createImageBitmap !== 'function') return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size <= KEEP_BELOW) { bmp.close(); return file; }
    const cv = document.createElement('canvas');
    cv.width = Math.round(bmp.width * scale); cv.height = Math.round(bmp.height * scale);
    const ctx = cv.getContext('2d')!;
    ctx.drawImage(bmp, 0, 0, cv.width, cv.height); bmp.close();
    let out = await toBlob(cv, 'image/png');
    if (!out || out.size > 5 * 1024 * 1024) {   // PNG pesado (foto): JPEG, com fundo branco onde havia transparência
      ctx.globalCompositeOperation = 'destination-over'; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
      out = (await toBlob(cv, 'image/jpeg', 0.88)) ?? out;
    }
    return out && out.size < file.size ? out : file;
  } catch { return file; }
}

export async function uploadImage(file: File): Promise<Img> {
  const blob = await prepareImage(file);
  const r = await fetch('/api/uploads', {
    method: 'POST',
    headers: { 'x-filename': encodeURIComponent(file.name || 'print.png'), 'content-type': blob.type || 'application/octet-stream' },
    body: blob,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d as any).error || 'Não consegui enviar a imagem.');
  return { id: d.id, name: d.name };
}

export const imgUrl = (id: string) => `/api/uploads/${id}`;
