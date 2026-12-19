import { useEffect, useRef, useState } from 'react';
import type { Preview, Task } from './api';
import { canSpeak, cancelSpeech, enqueue } from './tts';

/** Voz do boardvis: avisos falados (tarefa começou/pronta/falhou) e leitura das mensagens do agente. Uma chave liga/desliga tudo. */
const KEY = 'boardvis.voice';
const EVT = 'boardvis:voice';

export const voiceEnabled = () => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };

export function setVoiceEnabled(on: boolean) {
  try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* sem storage */ }
  window.dispatchEvent(new Event(EVT));
  if (!on) cancelSpeech();
}

export function useVoice() {
  const [on, setOn] = useState(voiceEnabled);
  useEffect(() => {
    const f = () => setOn(voiceEnabled());
    window.addEventListener(EVT, f); window.addEventListener('storage', f);
    return () => { window.removeEventListener(EVT, f); window.removeEventListener('storage', f); };
  }, []);
  return [on, setVoiceEnabled] as const;
}

/** Texto próprio para falar: sem markdown, sem código, sem URLs. */
export function plain(t: string) {
  return t.replace(/```[\s\S]*?```/g, ' trecho de código. ').replace(/`([^`]*)`/g, '$1').replace(/https?:\/\/\S+?(?=[.,;:!?)]*(?:\s|$))/g, 'um link')
    .replace(/[*_#>|]+/g, '').replace(/\s*\n+\s*/g, '. ').replace(/\s+/g, ' ').replace(/\.(\s*\.)+/g, '.').trim();
}
/** Versão curta, cortada no fim de uma frase. */
export function brief(t: string, max = 420) {
  const p = plain(t);
  if (p.length <= max) return p;
  const cut = p.slice(0, max), i = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  return `${i > 120 ? cut.slice(0, i + 1) : cut.replace(/\s+\S*$/, '')} … Os detalhes estão na tela.`;
}

/** Fala se a voz estiver ligada. Entra na fila (não interrompe o que já está falando). */
export function say(text: string) {
  if (!canSpeak || !voiceEnabled() || !text) return;
  enqueue(text);
}

const nm = (t: Task) => (t.title.length > 70 ? `${t.title.slice(0, 67)}…` : t.title);
function phrase(t: Task, was: string): string | null {
  const now = t.status;
  if (now === 'running' && ['ready', 'todo', 'backlog', 'failed', 'awaiting', 'pr_open'].includes(was)) return `Tarefa ${t.id}, ${nm(t)}: o agente começou a trabalhar.`;
  if (now === 'reviewing') return `Tarefa ${t.id}: o código está pronto, revisando agora.`;
  if (now === 'awaiting') return `Tarefa ${t.id}, ${nm(t)}, está pronta para você revisar. ${t.review?.approved ? 'A revisão aprovou.' : 'A revisão apontou ressalvas.'}`;
  if (now === 'failed') return `Tarefa ${t.id} falhou. ${brief(String(t.error || '').split('\n')[0], 160)}`;
  if (now === 'pr_open') return `Tarefa ${t.id}: o pull request foi aberto.`;
  return null;
}

/** Avisa por voz quando uma tarefa muda de estado e quando o teste ao vivo fica pronto. Não fala o que já estava assim ao abrir a página. */
export function useAnnounce(tasks: Task[], preview: Preview | null) {
  const prev = useRef<Map<number, string> | null>(null);
  useEffect(() => {
    if (prev.current) for (const t of tasks) {
      const was = prev.current.get(t.id);
      if (!was || was === t.status) continue;
      const p = phrase(t, was);
      if (p) say(p);
    }
    prev.current = new Map(tasks.map((t) => [t.id, t.status]));
  }, [tasks]);

  const pv = useRef<string | null>(null);
  useEffect(() => {
    const now = preview?.status ?? null;
    if (now === 'ready' && ['preparing', 'installing', 'starting'].includes(pv.current ?? '')) say(`O teste da tarefa ${preview!.taskId} está pronto. Escaneie o QR code com o Expo Go.`);
    if (now === 'error' && pv.current !== 'error') say('O teste ao vivo deu erro. Veja o log na aba Testar.');
    pv.current = now;
  }, [preview?.status]);   // eslint-disable-line react-hooks/exhaustive-deps
}
