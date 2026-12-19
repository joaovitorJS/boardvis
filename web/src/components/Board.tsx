import { useState } from 'react';
import type { Project, Task } from '../lib/api';
import { LANES, STATUS_TXT, ago, modelName, usd } from '../lib/domain';
import { api } from '../lib/api';
import { ActionButton } from './ActionButton';
import { Icon } from './Icon';

function StateLine({ t }: { t: Task }) {
  if (t.status === 'running' || t.status === 'ready')
    return <div className="c-state"><span className="sd run" /><span>{STATUS_TXT[t.status]}</span>{t.status === 'running' && <span className="bar" />}</div>;
  if (t.status === 'reviewing')
    return <div className="c-state"><span className="sd rev" /><span>Revisando</span><span className="bar rev" /></div>;
  if (t.status === 'awaiting')
    return <div className="c-state"><span className="sd acc" /><span>{t.review?.approved ? 'Revisão aprovada. Falta você.' : 'Pronta para você'}</span></div>;
  if (t.status === 'pr_open')
    return <div className="c-state"><span className="sd ok" /><span>PR aberto</span></div>;
  if (t.status === 'failed')
    return <div className="c-state"><span className="sd bad" /><span className="t">{(t.error || 'Falhou').split('\n')[0]}</span></div>;
  return null;
}

function Card({ t, onChanged, testing }: { t: Task; onChanged: () => Promise<void>; testing: boolean }) {
  const run = async () => { await api('POST', `/api/tasks/${t.id}/run`); await onChanged(); };
  const move = async (to: 'backlog' | 'todo') => { await api('POST', `/api/tasks/${t.id}/move`, { to }); await onChanged(); };
  const archive = async () => { await api('POST', `/api/tasks/${t.id}/archive`); await onChanged(); };
  const archivable = ['backlog', 'todo', 'failed', 'awaiting', 'pr_open'].includes(t.status);
  const hasActions = ['backlog', 'todo', 'failed', 'awaiting'].includes(t.status) || (t.status === 'pr_open' && !!t.pr_url);
  return (
    <article className={`card s-${t.status}${archivable ? ' has-arch' : ''}`}>
      {archivable && <ActionButton className="btn icon ghost card-arch" icon="archive" label="Arquivar tarefa" onAction={archive} />}
      <a className="card-main" href={`/tarefa/?id=${t.id}`} aria-label={`Abrir tarefa ${t.title}`}>
        <span className="c-top"><span className="c-id">#{t.id}</span><span className="c-time" title={t.created_at}>{ago(t.created_at)}</span></span>
        <span className="c-title">{t.title}</span>
        {t.status === 'awaiting' && t.review?.summary
          ? <span className="c-desc c-sum">{t.review.summary}</span>
          : t.description.trim() && <span className="c-desc">{t.description.trim()}</span>}
        <span className="c-meta">
          {!!t.images?.length && <span className="tag" title={`${t.images.length} imagem(ns) anexada(s)`}><Icon name="image" />{t.images.length}</span>}
          <span className="tag acc" title={t.model ? 'Modelo da tarefa' : 'Modelo sugerido'}>{t.model ? modelName(t.model) : t.suggested_model ? `${modelName(t.suggested_model)} ✦` : 'Sem modelo'}</span>
          {t.cost_usd > 0 && <span className="tag" title="Custo acumulado">{usd(t.cost_usd)}</span>}
          {t.cycles > 0 && <span className="tag">ciclo {t.cycles}</span>}
          {t.review && <span className={`tag ${t.review.approved ? 'ok' : 'bad'}`}>{t.review.approved ? 'revisão ok' : 'reprovada'}</span>}
          {testing && <span className="tag ok"><Icon name="play" />em teste</span>}
        </span>
        <StateLine t={t} />
      </a>
      {hasActions && (
        <div className="card-act">
          {t.status === 'backlog' && <ActionButton className="btn primary" icon="plus" onAction={() => move('todo')}>Pôr em “Para fazer”</ActionButton>}
          {t.status === 'todo' && <ActionButton className="btn primary" icon="play" onAction={run}>Executar</ActionButton>}
          {t.status === 'failed' && <ActionButton icon="retry" onAction={run}>Tentar de novo</ActionButton>}
          {t.status === 'awaiting' && <a className="btn primary" href={`/tarefa/?id=${t.id}&tab=revisao`}><Icon name="eye" />Revisar</a>}
          {t.status === 'pr_open' && t.pr_url && <a className="btn" href={t.pr_url} target="_blank" rel="noopener"><Icon name="link" />Abrir PR</a>}
        </div>
      )}
    </article>
  );
}

const loadCollapsed = (): Record<string, boolean> => { try { return JSON.parse(localStorage.getItem('boardvis.collapsed') || '{}'); } catch { return {}; } };

export function Board({ project, tasks, loading, testingId, onChanged, onNewProject }: {
  project: Project | null; tasks: Task[]; loading: boolean; testingId: number | null;
  onChanged: () => Promise<void>; onNewProject: () => void;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(loadCollapsed);
  const toggle = (key: string) => setCollapsed((c) => {
    const n = { ...c, [key]: !c[key] };
    try { localStorage.setItem('boardvis.collapsed', JSON.stringify(n)); } catch { /* ignora */ }
    return n;
  });
  if (!project)
    return (
      <main id="board" className="board" tabIndex={-1}>
        <div className="hero">
          <h2>Vamos começar</h2>
          <p>O boardvis pega tarefas do seu quadro e faz o agente executar, revisar e preparar o PR.</p>
          <div className="steps">
            <div><b>1</b>Escolha uma pasta git</div>
            <div><b>2</b>Crie tarefas e toque em Executar</div>
            <div><b>3</b>Aprove e o PR é aberto</div>
          </div>
          <button className="btn primary big" onClick={onNewProject}><Icon name="plus" />Criar primeiro projeto</button>
        </div>
      </main>
    );
  if (loading)
    return (
      <main id="board" className="board" aria-busy="true" tabIndex={-1}>
        {[0, 1, 2].map((i) => <section className="lane" key={i}><div className="lane-h"><h2>…</h2></div><div className="lane-body"><div className="sk" /><div className="sk" /></div></section>)}
      </main>
    );
  return (
    <main id="board" className="board" aria-label="Quadro de tarefas" tabIndex={-1}>
      {LANES.map((lane) => {
        const items = tasks.filter((t) => (lane.statuses as readonly string[]).includes(t.status));
        if ('hideEmpty' in lane && lane.hideEmpty && !items.length) return null;
        const attn = 'attn' in lane && lane.attn && items.length > 0;
        if (collapsed[lane.key])
          return (
            <section key={lane.key} className={`lane collapsed${attn ? ' attn' : ''}`} aria-label={lane.label}>
              <button className="lane-strip" aria-expanded="false" aria-label={`Expandir coluna ${lane.label}, ${items.length} ${items.length === 1 ? 'tarefa' : 'tarefas'}`} onClick={() => toggle(lane.key)}>
                <span className={`cnt${attn ? ' hot' : ''}`}>{items.length}</span>
                <span className="strip-label">{lane.label}</span>
                <Icon name="back" />
              </button>
            </section>
          );
        return (
          <section key={lane.key} className={`lane${'attn' in lane && lane.attn && items.length ? ' attn' : ''}${'muted' in lane && lane.muted ? ' muted' : ''}`} aria-label={lane.label}>
            <div className="lane-h">
              {lane.key === 'failed' && <Icon name="alert" />}
              {lane.key === 'backlog' && <Icon name="lock" />}
              <h2>{lane.label}</h2>{'sub' in lane && <span className="lane-sub">{lane.sub}</span>}<span className="cnt">{items.length}</span>
              <button className="btn ghost icon lane-min" aria-expanded="true" aria-label={`Minimizar coluna ${lane.label}`} title="Minimizar" onClick={() => toggle(lane.key)}><Icon name="back" /></button>
            </div>
            <div className="lane-body">
              {items.length ? items.map((t) => <Card key={t.id} t={t} onChanged={onChanged} testing={testingId === t.id} />) : <div className="empty-lane">{lane.empty}</div>}
            </div>
          </section>
        );
      })}
    </main>
  );
}
