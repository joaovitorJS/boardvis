import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DATA_DIR } from './db.ts';

const exec = promisify(execFile);

/** Voz neural gerada pelo servidor (pacote edge-tts, instalado em ~/.boardvis/venv). O texto falado vai ao serviço online de voz da Microsoft. */
const BIN = process.env.BOARDVIS_TTS_BIN ?? join(homedir(), '.boardvis', 'venv', 'bin', 'edge-tts');
const CACHE = join(DATA_DIR, 'tts-cache');
export const TTS_VOICES: Record<string, string> = {
  'en-US-BrianMultilingualNeural': 'Brian (homem, neutro) — recomendada, a mais rápida',
  'en-US-AndrewMultilingualNeural': 'Andrew (homem, calmo e técnico) — mais lenta',
  'en-US-EmmaMultilingualNeural': 'Emma (mulher, clara)',
  'en-US-AvaMultilingualNeural': 'Ava (mulher, expressiva)',
};
export const DEFAULT_TTS_VOICE = 'en-US-BrianMultilingualNeural';
export const ttsAvailable = () => existsSync(BIN);

// limpa áudios com mais de 14 dias
try {
  mkdirSync(CACHE, { recursive: true });
  for (const f of readdirSync(CACHE)) { const p = join(CACHE, f); if (Date.now() - statSync(p).mtimeMs > 14 * 864e5) rmSync(p, { force: true }); }
} catch { /* sem cache */ }

let running = 0;
const waiting: (() => void)[] = [];
const MAX = 3;   // sínteses simultâneas; as demais esperam a vez
async function slot() { if (running >= MAX) await new Promise<void>((r) => waiting.push(r)); running++; }
const release = () => { running--; waiting.shift()?.(); };
export async function synth(text: string, voice: string): Promise<Buffer> {
  if (!ttsAvailable()) throw new Error('A voz do servidor não está instalada.');
  if (!(voice in TTS_VOICES)) throw new Error('Voz inválida.');
  const t = text.replace(/\s+/g, ' ').trim().slice(0, 1500);
  if (!t) throw new Error('Texto vazio.');
  const key = createHash('sha1').update(`${voice}\n${t}`).digest('hex');
  const out = join(CACHE, `${key}.mp3`);
  if (existsSync(out)) return readFileSync(out);
  await slot();
  if (existsSync(out)) { release(); return readFileSync(out); }   // outro pedido igual terminou enquanto esperávamos
  const src = join(CACHE, `${key}.txt`);
  try {
    writeFileSync(src, t);   // o texto vai por arquivo: nunca passa por shell
    for (let attempt = 1; ; attempt++) {   // o serviço às vezes fecha a conexão antes do áudio: tenta mais uma vez
      try { await exec(BIN, ['--voice', voice, '--file', src, '--write-media', out], { timeout: 25_000 }); break; }
      catch (e) { if (attempt >= 2) throw e; rmSync(out, { force: true }); }
    }
    return readFileSync(out);
  } catch (e: any) {
    rmSync(out, { force: true });
    throw new Error(`Não consegui gerar a voz: ${String(e.stderr || e.message).trim().split('\n').pop()?.slice(0, 200)}`);
  } finally { release(); rmSync(src, { force: true }); }
}
