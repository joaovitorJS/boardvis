import { useEffect, useState } from 'react';
import { segments } from './segment';

/**
 * Fala com UMA voz só (sem alternar entre vozes no meio da frase).
 * Ordem da escolha automática: voz multilíngue do navegador (ex.: Thalita no Edge) -> voz neural multilíngue do servidor -> melhor voz em português do navegador.
 */
export const canSpeak = typeof window !== 'undefined' && 'speechSynthesis' in window;

type V = SpeechSynthesisVoice;
const K = 'boardvis.voice.choice';   // '' = automática | 'srv:<voz>' = voz do servidor | 'br:<nome>' = voz do navegador
export const getChoice = () => { try { return localStorage.getItem(K) || ''; } catch { return ''; } };
export function setChoice(v: string) {
  try { localStorage.setItem(K, v); } catch { /* sem storage */ }
  window.dispatchEvent(new Event('boardvis:voices'));
}

// ---------- voz neural do servidor ----------
export type Srv = { available: boolean; default: string; voices: Record<string, string> };
let srv: Srv | null = null;
let srvLoad: Promise<void> | null = null;
export const serverVoices = () => srv;
export function loadServerVoices() {
  srvLoad ??= fetch('/api/tts/status').then((r) => r.json()).then((s) => { srv = s; window.dispatchEvent(new Event('boardvis:voices')); }).catch(() => { srv = { available: false, default: '', voices: {} }; });
  return srvLoad;
}

// ---------- vozes do navegador ----------
const isMulti = (v: V) => /multilingual/i.test(v.name);
const isNatural = (v: V) => /natural|online/i.test(v.name);
const scorePt = (v: V) => (v.lang === 'pt-BR' ? 10 : 0) + (/thalita/i.test(v.name) ? 30 : 0) + (isMulti(v) ? 100 : 0) + (isNatural(v) ? 50 : 0) + (/google/i.test(v.name) ? 20 : 0) + (/microsoft/i.test(v.name) ? 10 : 0);
export const allVoices = (): V[] => (canSpeak ? window.speechSynthesis.getVoices() : []);
/** Vozes que servem para o português (e as multilíngues de qualquer idioma). */
export const browserVoices = () => allVoices().filter((v) => /^pt/i.test(v.lang) || isMulti(v)).sort((a, b) => scorePt(b) - scorePt(a));

export type Resolved = { kind: 'browser'; voice: V; multi: boolean } | { kind: 'server'; voice: string } | { kind: 'browser-plain'; voice: V | null };
export function resolveVoice(): Resolved {
  const c = getChoice(), bv = browserVoices();
  if (c.startsWith('srv:') && srv?.available && c.slice(4) in srv.voices) return { kind: 'server', voice: c.slice(4) };
  if (c.startsWith('br:')) { const v = bv.find((x) => x.name === c.slice(3)); if (v) return { kind: 'browser', voice: v, multi: isMulti(v) }; }
  const multi = bv.find(isMulti);
  if (multi) return { kind: 'browser', voice: multi, multi: true };                                  // Thalita no Edge
  if (srv?.available) return { kind: 'server', voice: srv.default };
  return { kind: 'browser-plain', voice: bv.find((v) => /^pt/i.test(v.lang)) ?? null };
}

if (typeof window !== 'undefined') void loadServerVoices();

export function useVoices() {
  const [n, setN] = useState(0);
  useEffect(() => {
    loadServerVoices();
    if (!canSpeak) return;
    const f = () => setN((x) => x + 1);
    window.speechSynthesis.addEventListener('voiceschanged', f); window.addEventListener('boardvis:voices', f);
    return () => { window.speechSynthesis.removeEventListener('voiceschanged', f); window.removeEventListener('boardvis:voices', f); };
  }, []);
  return n;
}

// ---------- estado da fala (para os botões mostrarem "gerando" / "tocando") ----------
export type SpeechState = { phase: 'idle' | 'loading' | 'playing'; tag: string };
let state: SpeechState = { phase: 'idle', tag: '' };
const setState = (phase: SpeechState['phase'], tag = '') => {
  if (state.phase === phase && state.tag === tag) return;
  state = { phase, tag }; window.dispatchEvent(new Event('boardvis:speech'));
};
export function useSpeechState(): SpeechState {
  const [s, setS] = useState(state);
  useEffect(() => { const f = () => setS(state); f(); window.addEventListener('boardvis:speech', f); return () => window.removeEventListener('boardvis:speech', f); }, []);
  return s;
}

// ---------- fala ----------
const normalize = (t: string) => segments(t).map((s) => s.text).join('');   // lifeBlocks -> "life Blocks", a.tsx -> "a dot t s x"
type Item = { text: string; tag: string };
const pending: Item[] = [];      // barrado pelo navegador por falta de interação: sai no próximo toque/tecla
const queue: Item[] = [];        // textos aguardando a vez
let playing: HTMLAudioElement | null = null;
let busy = false;
let epoch = 0;                   // muda ao cancelar: descarta o que estava a caminho

function browserSpeak(text: string, v: V | null, plain: boolean, tag = '') {
  const t = plain ? normalize(text).replace(/ dot /g, ' ponto ').replace(/ slash /g, ' barra ') : normalize(text);
  const u = new SpeechSynthesisUtterance(t);
  u.lang = v?.lang ?? 'pt-BR';
  if (v) u.voice = v;
  u.onstart = () => setState('playing', tag);
  u.onend = () => { if (!window.speechSynthesis.pending) setState('idle'); };
  u.onerror = (e) => { if (e.error === 'not-allowed') pending.push({ text, tag }); if (!window.speechSynthesis.pending) setState('idle'); };
  setState('loading', tag);
  window.speechSynthesis.speak(u);
}

/** Quebra em frases e junta as curtas, para o primeiro trecho ser pequeno e a fala começar rápido. */
function chunks(t: string): string[] {
  const out: string[] = []; let cur = '';
  for (const sentence of t.split(/(?<=[.!?…])\s+/)) {
    cur = cur ? `${cur} ${sentence}` : sentence;
    if (cur.length >= (out.length ? 120 : 70)) { out.push(cur); cur = ''; }
  }
  if (cur) out.push(cur);
  return out;
}
const fetchAudio = (text: string, voice: string): Promise<string | null> =>
  fetch('/api/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, voice }), signal: AbortSignal.timeout(20_000) })
    .then(async (res) => (res.ok ? URL.createObjectURL(await res.blob()) : null)).catch(() => null);

async function pump() {
  if (busy) return; busy = true;
  try {
    while (queue.length) {
      const { text, tag } = queue.shift()!, my = epoch;
      await loadServerVoices();   // garante que já sabemos se o servidor tem voz
      const r = resolveVoice();
      if (r.kind !== 'server') { if (canSpeak) browserSpeak(text, r.voice, r.kind === 'browser-plain', tag); continue; }
      setState('loading', tag);
      // Frases pedidas ao mesmo tempo e tocadas em ordem: a primeira começa logo, sem esperar o texto todo.
      const parts = chunks(normalize(text));
      const got = parts.map((p) => fetchAudio(p, r.voice));
      for (let i = 0; i < parts.length; i++) {
        const url = await got[i];
        if (my !== epoch) { if (url) URL.revokeObjectURL(url); continue; }
        if (!url) { if (canSpeak) browserSpeak(parts[i], browserVoices().find((v) => /^pt/i.test(v.lang)) ?? null, true, tag); continue; }   // sem voz do servidor: cai para o navegador
        const a = new Audio(url); playing = a;
        try {
          await a.play(); setState('playing', tag);
          await new Promise<void>((done) => { a.onended = () => done(); a.onerror = () => done(); a.onpause = () => done(); });
        } catch (e: any) { if (e?.name === 'NotAllowedError') { pending.push({ text: parts.slice(i).join(' '), tag }); break; } }
        finally { URL.revokeObjectURL(url); if (playing === a) playing = null; }
        if (my !== epoch) break;
        if (i < parts.length - 1) setState('loading', tag);   // aguardando o próximo trecho
      }
      got.forEach((g) => g.then((u) => u && URL.revokeObjectURL(u)).catch(() => {}));   // libera o que sobrou ao cancelar
    }
  } finally { busy = false; if (!queue.length && !(canSpeak && window.speechSynthesis.speaking)) setState('idle'); }
}

const flush = () => { const items = pending.splice(0); items.forEach((i) => enqueue(i.text, i.tag)); };
if (typeof window !== 'undefined') { window.addEventListener('pointerdown', flush, { passive: true }); window.addEventListener('keydown', flush); }

/** Entra na fila (não interrompe o que já está falando). */
export function enqueue(text: string, tag = '') { if (!text.trim()) return; queue.push({ text, tag }); setState('loading', tag); void pump(); }
export function cancelSpeech() {
  epoch++; queue.length = 0; pending.length = 0; setState('idle');
  if (playing) { playing.pause(); playing = null; }
  if (canSpeak) window.speechSynthesis.cancel();
}
/** Interrompe tudo e fala só isto. */
export function speakNow(text: string, tag = '') { cancelSpeech(); enqueue(text, tag); }
export const isSpeaking = () => !!playing || busy || (canSpeak && window.speechSynthesis.speaking);
