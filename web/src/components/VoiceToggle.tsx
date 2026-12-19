import { canSpeak } from '../lib/speech';
import { say, useVoice } from '../lib/voice';
import { Icon } from './Icon';

/** Liga e desliga a voz do agente (avisos e leitura das mensagens). Só o ícone; a escolha da voz fica na barra lateral. */
export function VoiceToggle() {
  const [on, setOn] = useVoice();
  if (!canSpeak) return null;
  const toggle = () => {
    const next = !on;
    setOn(next);
    if (next) setTimeout(() => say('Voz ligada. Vou avisar quando alguma tarefa começar, ficar pronta ou falhar.'), 50);   // o toque também libera a fala no navegador
  };
  return (
    <button className={`btn icon${on ? ' primary' : ''}`} onClick={toggle} aria-pressed={on}
      aria-label={on ? 'Voz do agente ligada. Tocar para desligar' : 'Voz do agente desligada. Tocar para ligar'} title={on ? 'Voz ligada' : 'Voz desligada'}>
      <Icon name={on ? 'volume' : 'volume-off'} />
    </button>
  );
}
