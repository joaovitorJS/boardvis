import { useState } from 'react';
import type { Project } from '../lib/api';
import { canSpeak } from '../lib/speech';
import { Icon } from './Icon';
import { VoiceDialog } from './VoiceDialog';

export function Sidebar({ projects, current, awaiting, online, onSelect, onNew, onProfiles }: {
  projects: Project[]; current: number | null; awaiting: number; online: boolean;
  onSelect: (id: number) => void; onNew: () => void; onProfiles: () => void;
}) {
  const [voiceOpen, setVoiceOpen] = useState(false);
  return (
    <aside className="side" aria-label="Projetos">
      <div className="brand"><span className="logo" aria-hidden="true" /><span>boardvis</span></div>
      <div className="side-label">Projetos</div>
      <nav className="projects">
        {projects.map((p) => (
          <button key={p.id} className="proj" aria-current={p.id === current} onClick={() => onSelect(p.id)}>
            <Icon name="folder" />
            <span className="nm">{p.name}</span>
            {p.id === current && awaiting > 0 && <span className="pill" aria-label={`${awaiting} aguardando você`}>{awaiting}</span>}
          </button>
        ))}
      </nav>
      <button className="btn ghost block" onClick={onNew}><Icon name="plus" />Novo projeto</button>
      <button className="btn ghost block" onClick={onProfiles}><Icon name="cpu" />Perfis do Claude</button>
      {canSpeak && <button className="btn ghost block" onClick={() => setVoiceOpen(true)}><Icon name="volume" />Voz do agente</button>}
      {voiceOpen && <VoiceDialog onClose={() => setVoiceOpen(false)} />}
      <div className="side-foot">
        <span className={`dot ${online ? 'ok' : 'bad'}`} aria-hidden="true" />
        <span>{online ? 'Servidor local' : 'Sem conexão'}</span>
      </div>
    </aside>
  );
}
