import { useEffect, useRef, useState } from 'react';
import { useVoice } from '../lib/voice';
import { browserVoices, cancelSpeech, getChoice, resolveVoice, serverVoices, setChoice, speakNow, useVoices } from '../lib/tts';

const SAMPLE = 'A tarefa 5 fez o commit na branch main e abriu o pull request. O build do React passou, e o arquivo settings.tsx foi atualizado.';

/** Escolha da voz: uma voz só, que lê português e inglês juntos. */
export function VoiceDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useVoices();
  const [on, setOn] = useVoice();
  const [choice, setCh] = useState(getChoice());
  useEffect(() => {
    const d = ref.current!; if (!d.open) d.showModal();
    const c = () => { cancelSpeech(); onClose(); };
    d.addEventListener('close', c); return () => d.removeEventListener('close', c);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const srv = serverVoices(), bv = browserVoices(), cur = resolveVoice();
  const name = (v: SpeechSynthesisVoice) => `${v.name.replace(/^Microsoft /, '')} (${v.lang})`;
  const now = cur.kind === 'server' ? `${srv?.voices[cur.voice] ?? cur.voice} — voz do servidor` : cur.voice ? `${name(cur.voice)} — voz do navegador` : 'nenhuma voz em português encontrada';
  const hasThalita = bv.some((v) => /thalita/i.test(v.name));
  return (
    <dialog ref={ref} className="dialog">
      <form onSubmit={(e) => { e.preventDefault(); ref.current?.close(); }}>
        <div className="dh"><h2>Voz do agente</h2><p>Uma voz só, que lê português e inglês juntos.</p></div>
        <div className="db">
          <label className="chk"><input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} />Falar avisos e mensagens do agente</label>
          <div className="field"><label htmlFor="v-sel">Voz</label>
            <select id="v-sel" className="input" value={choice} onChange={(e) => { setCh(e.target.value); setChoice(e.target.value); }}>
              <option value="">Automática</option>
              {srv?.available && <optgroup label="Neurais, geradas pelo servidor (multilíngues)">
                {Object.entries(srv.voices).map(([id, label]) => <option key={id} value={`srv:${id}`}>{label}</option>)}
              </optgroup>}
              {bv.length > 0 && <optgroup label="Do navegador">
                {bv.map((v) => <option key={v.name} value={`br:${v.name}`}>{name(v)}</option>)}
              </optgroup>}
            </select>
            <div className="help">Em uso: {now}</div>
          </div>
          <div><button type="button" className="btn" onClick={() => speakNow(SAMPLE)}>Testar a voz</button></div>
          {!hasThalita && <p className="help">A voz <b>Thalita Multilingual</b> só existe no Microsoft Edge (Configurações do Windows → Hora e idioma → Fala, para baixá-la). Aqui, a automática usa uma voz neural multilíngue do servidor.</p>}
          {cur.kind === 'server' && <p className="help">As vozes do servidor enviam o texto falado ao serviço online de voz da Microsoft. Para não enviar nada, escolha uma voz “Do navegador”.</p>}
        </div>
        <div className="df"><button type="submit" className="btn big primary">Pronto</button></div>
      </form>
    </dialog>
  );
}
