import type { Task } from '../lib/api';
import { api } from '../lib/api';
import { STATUS_TXT, ago, modelName } from '../lib/domain';
import { ActionButton } from './ActionButton';
import { Icon } from './Icon';

/** Tarefas arquivadas: fora do quadro, mas com tudo preservado. Dá para abrir ou desarquivar. */
export function ArchivedList({ tasks, onChanged, onBack }: { tasks: Task[]; onChanged: () => Promise<void>; onBack: () => void }) {
  return (
    <main className="board archived" id="board">
      <div className="arch-head">
        <button className="btn" onClick={onBack}><Icon name="back" />Voltar ao quadro</button>
        <h2>Arquivadas <span className="count">{tasks.length}</span></h2>
      </div>
      {tasks.length === 0 && <p className="help">Nenhuma tarefa arquivada.</p>}
      <ul className="arch-list">
        {[...tasks].sort((a, b) => (b.archived_at ?? '').localeCompare(a.archived_at ?? '')).map((t) => (
          <li key={t.id} className="arch-row">
            <a className="arch-main" href={`/tarefa/?id=${t.id}`}>
              <span className="c-id">#{t.id}</span>
              <span className="c-title">{t.title}</span>
              <span className="c-meta">
                <span className="tag">{STATUS_TXT[t.status] ?? t.status}</span>
                {t.model && <span className="tag acc">{modelName(t.model)}</span>}
                <span className="c-time">arquivada {ago(t.archived_at)}</span>
              </span>
            </a>
            <ActionButton className="btn" icon="back" onAction={async () => { await api('POST', `/api/tasks/${t.id}/unarchive`); await onChanged(); }}>Desarquivar</ActionButton>
          </li>
        ))}
      </ul>
    </main>
  );
}
