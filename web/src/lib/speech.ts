import { useCallback, useEffect, useRef, useState } from 'react';

const SR: any = typeof window !== 'undefined' ? (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition : null;
export const canDictate = !!SR;
export { canSpeak } from './tts';

const ERRORS: Record<string, string> = {
  'not-allowed': 'Permita o microfone no navegador (ícone de cadeado na barra de endereço).',
  'service-not-allowed': 'O navegador bloqueou o reconhecimento de voz.',
  'no-speech': 'Não ouvi nada. Tente de novo.',
  'audio-capture': 'Nenhum microfone encontrado.',
  network: 'O reconhecimento de voz precisa de internet.',
};

/** Ditado por voz (pt-BR). `onText` recebe o texto parcial enquanto fala; `onDone` o texto final ao parar. */
export function useDictation(onText: (t: string) => void, onDone: (t: string) => void, onError: (m: string) => void) {
  const [listening, setListening] = useState(false);
  const rec = useRef<any>(null);
  const text = useRef('');
  const cb = useRef({ onText, onDone, onError });
  cb.current = { onText, onDone, onError };

  const stop = useCallback(() => rec.current?.stop(), []);
  // Cancela sem entregar o que foi captado (ao contrário de stop, que entrega o texto final).
  const cancel = useCallback(() => { text.current = ''; rec.current?.abort(); }, []);
  const start = useCallback(() => {
    if (!SR || rec.current) return;
    const r = new SR();
    r.lang = 'pt-BR'; r.interimResults = true; r.continuous = false; r.maxAlternatives = 1;
    text.current = '';
    r.onresult = (e: any) => {
      let t = '';
      for (let i = 0; i < e.results.length; i++) t += e.results[i][0].transcript;
      text.current = t; cb.current.onText(t);
    };
    r.onerror = (e: any) => { if (e.error !== 'aborted') cb.current.onError(ERRORS[e.error] ?? `Erro de voz: ${e.error}`); };
    r.onend = () => { rec.current = null; setListening(false); if (text.current.trim()) cb.current.onDone(text.current.trim()); };
    rec.current = r;
    try { r.start(); setListening(true); } catch { rec.current = null; }
  }, []);

  useEffect(() => () => rec.current?.abort(), []);
  return { listening, start, stop, cancel };
}

export { speakNow as speak, cancelSpeech as stopSpeaking, useSpeechState } from './tts';
