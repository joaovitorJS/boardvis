import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, all, get, run } from './db.ts';

export const UPLOAD_DIR = join(DATA_DIR, 'uploads');
mkdirSync(UPLOAD_DIR, { recursive: true });

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

/** Tipo real pelos primeiros bytes (o nome e o Content-Type enviados pelo navegador não são confiáveis). */
export function sniffImage(b: Buffer): string | null {
  if (b.length > 12 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 6 && b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// O nome vai para o prompt do agente: tira quebras de linha e caracteres de controle.
const cleanName = (n: string) => n.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'imagem';

export type Upload = { id: string; name: string; mime: string; size: number };

export function saveUpload(buf: Buffer, name: string): Upload {
  const mime = sniffImage(buf);
  if (!mime) throw new Error('Isso não parece uma imagem (use PNG, JPG, WebP ou GIF).');
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('Imagem grande demais (máximo 15 MB).');
  const id = randomUUID();
  writeFileSync(join(UPLOAD_DIR, `${id}.${EXT[mime]}`), buf);
  const u = { id, name: cleanName(name), mime, size: buf.length };
  run('INSERT INTO uploads (id, name, mime, size) VALUES (?,?,?,?)', u.id, u.name, u.mime, u.size);
  return u;
}

export const getUpload = (id: string): (Upload & { path: string }) | null => {
  const u = get('SELECT id, name, mime, size FROM uploads WHERE id = ?', id);
  if (!u) return null;
  const path = join(UPLOAD_DIR, `${u.id}.${EXT[u.mime]}`);
  return existsSync(path) ? { ...u, path } : null;
};

/** Só ids de uploads que existem; ignora o resto. */
export const validIds = (ids: unknown): string[] =>
  (Array.isArray(ids) ? ids : []).map(String).filter((id, i, a) => a.indexOf(id) === i && !!get('SELECT 1 AS x FROM uploads WHERE id = ?', id)).slice(0, 12);

export function linkImages(taskId: number, ids: string[]) {
  for (const id of ids) run('INSERT OR IGNORE INTO task_images (task_id, upload_id) VALUES (?, ?)', taskId, id);
}
export const unlinkImage = (taskId: number, id: string) => run('DELETE FROM task_images WHERE task_id = ? AND upload_id = ?', taskId, id);

export const taskImages = (taskId: number): (Upload & { sent: number })[] =>
  all('SELECT u.id, u.name, u.mime, u.size, ti.sent FROM task_images ti JOIN uploads u ON u.id = ti.upload_id WHERE ti.task_id = ? ORDER BY u.created_at, u.id', taskId);

/** Texto para o prompt do agente com o caminho de cada imagem (Claude e Grok abrem imagens com a ferramenta Read). */
export function imageNote(list: Pick<Upload, 'id'>[]): string {
  const rows = list.map((i) => getUpload(i.id)).filter(Boolean) as (Upload & { path: string })[];
  if (!rows.length) return '';
  return `\n\nImagens anexadas pelo usuário (prints e referências visuais). Abra cada uma com a ferramenta Read antes de agir e use-as como referência:\n${rows.map((r) => `- ${r.path} (${r.name})`).join('\n')}`;
}

export const markSent = (taskId: number, ids: string[]) => { for (const id of ids) run('UPDATE task_images SET sent = 1 WHERE task_id = ? AND upload_id = ?', taskId, id); };

/** Apaga arquivos órfãos (sem tarefa e sem aparecer numa conversa) com mais de 7 dias: o que foi colado e nunca enviado. */
export function cleanupUploads() {
  const old = all(`SELECT id, mime FROM uploads WHERE created_at < datetime('now', '-7 days')
    AND NOT EXISTS (SELECT 1 FROM task_images WHERE upload_id = uploads.id)
    AND NOT EXISTS (SELECT 1 FROM events WHERE images IS NOT NULL AND instr(images, uploads.id) > 0)`);
  for (const u of old) { rmSync(join(UPLOAD_DIR, `${u.id}.${EXT[u.mime]}`), { force: true }); run('DELETE FROM uploads WHERE id = ?', u.id); }
  // Arquivos sem linha no banco (ex.: banco recriado).
  for (const f of readdirSync(UPLOAD_DIR)) {
    const id = f.split('.')[0];
    if (!get('SELECT 1 AS x FROM uploads WHERE id = ?', id) && Date.now() - statSync(join(UPLOAD_DIR, f)).mtimeMs > 864e5) rmSync(join(UPLOAD_DIR, f), { force: true });
  }
}
