import { useState } from 'react';
import { api, type Preview, type Project } from '../lib/api';
import { ActionButton } from './ActionButton';
import { modelName } from '../lib/domain';
import { Icon } from './Icon';
import { VoiceToggle } from './VoiceToggle';
import { UsageDialog } from './UsageDialog';

export function Topbar({ project, preview, archived, showArchived, onToggleArchived, onSettings, onNewTask, onChanged }: { project: Project | null; preview: Preview | null; archived: number; showArchived: boolean; onToggleArchived: () => void; onSettings: () => void; onNewTask: () => void; onChanged: () => Promise<void> }) {
  const [usage, setUsage] = useState(false);
  if (!project) return <header className="top"><h1>Bem-vindo</h1></header>;
  return (
    <header className="top">
      <h1>{project.name}</h1>
      <div className="chips">
        <button type="button" className="chip chip-btn" title="Ver o uso do plano (5 horas e semana)" aria-haspopup="dialog" onClick={() => setUsage(true)}><Icon name="cpu" />{project.profile}</button>
        {project.default_exec_model && <span className="chip" title="Agente que executa as tarefas novas (Ajustes do projeto)"><Icon name="bot" />Executa: {modelName(project.default_exec_model)}</span>}
        <span className="chip" title="Branch base"><Icon name="branch" />{project.base_branch}</span>
        <span className="chip" title="Modelo de revisão"><Icon name="eye" />Revisão: {modelName(project.reviewer_model)}</span>
      </div>
      {preview && (
        <div className="chip live" role="status" title={`A pasta do projeto está na branch ${preview.branch} (detached)`}>
          <Icon name="play" />Teste: <a href={`/tarefa/?id=${preview.taskId}&tab=testar`}>tarefa #{preview.taskId}</a>
          <ActionButton className="btn mini" onAction={async () => { await api('DELETE', '/api/preview'); await onChanged(); }}>Parar</ActionButton>
        </div>
      )}
      <div className="top-actions">
        <VoiceToggle />
        {(archived > 0 || showArchived) && <button className={`btn${showArchived ? ' primary' : ''}`} onClick={onToggleArchived} aria-pressed={showArchived}><Icon name="archive" />Arquivadas ({archived})</button>}
        <button className="btn icon" onClick={onSettings} aria-label="Ajustes do projeto" title="Ajustes do projeto"><Icon name="settings" /></button>
        <button className="btn primary" onClick={onNewTask}><Icon name="plus" />Nova tarefa</button>
      </div>
      {usage && <UsageDialog profile={project.profile} onClose={() => setUsage(false)} />}
    </header>
  );
}
