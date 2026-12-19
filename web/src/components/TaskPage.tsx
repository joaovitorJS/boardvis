import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type Preview, type Project, type Task, type TaskEvent } from '../lib/api';
import { STATUS_TXT, engineOf, modelName, modelShort, statusTone, type Engine } from '../lib/domain';
import { canDictate, useDictation } from '../lib/speech';
import { ActionButton } from './ActionButton';
import { ConfirmDialog } from './Dialogs';
import { Icon } from './Icon';
import { brief, say, useAnnounce } from '../lib/voice';
import { VoiceToggle } from './VoiceToggle';
import { AttachButton, AttachStrip, Thumbs, useAttachments } from './Attach';
import { Conversation, DiffTab, PreviewPanel, ReviewSummary, SessionPanel, Stepper } from './TaskParts';
import { ToastProvider, useToast } from './Toasts';

type Tab = 'agente' | 'revisao' | 'codigo' | 'sessao' | 'testar' | 'detalhes';
const ENGINES: [Engine, string][] = [['claude', 'Claude'], ['grok', 'Grok'], ['agy', 'Antigravity']];
type Draft = { title?: string; description?: string; model?: string };
const CHIPS = ['Explique o que você mudou', 'Rode os testes de novo', 'Adicione testes para isso'];

function Page() {
  const toast = useToast();
  const params = new URLSearchParams(typeof location !== 'undefined' ? location.search : '');
  const id = Number(params.get('id'));

  const [task, setTask] = useState<Task | null | undefined>(undefined);   // undefined = carregando, null = não existe
  const [project, setProject] = useState<Project | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [profiles, setProfiles] = useState<{ name: string; config_dir: string | null }[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [tab, setTab] = useState<Tab>(() => {
    const t = params.get('tab') ?? '';
    return (({ conversa: 'agente', celular: 'testar' } as Record<string, string>)[t] ?? (t || 'agente')) as Tab;   // aceita links antigos (?tab=celular)
  });
  const [draft, setDraft] = useState<Draft>({});
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const last = useRef(0);
  const lastJson = useRef('');
  const base = useRef('');
  const box = useRef<HTMLTextAreaElement>(null);
  const autoSend = useRef(true);
  const att = useAttachments();
  try { autoSend.current = localStorage.getItem('boardvis.autoSend') !== '0'; } catch { /* padrão */ }

  const load = useCallback(async () => {
    try {
      const [t, pv] = await Promise.all([api<Task>('GET', `/api/tasks/${id}`), api<Preview | null>('GET', '/api/preview')]);
      if (!t || !t.id) { setTask(null); return; }
      const j = JSON.stringify(t);
      if (j !== lastJson.current) { lastJson.current = j; setTask(t); }
      setPreview(pv);
    } catch { /* tenta de novo no próximo ciclo */ }
  }, [id]);
  const heard = useRef(false);
  const speakTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const loadEvents = useCallback(async () => {
    const evs = await api<TaskEvent[]>('GET', `/api/tasks/${id}/events?since=${last.current}`).catch(() => []);
    if (evs.length) {
      last.current = evs[evs.length - 1].id; setEvents((s) => [...s, ...evs]);
      const texts = evs.filter((e) => e.kind === 'text');
      if (heard.current && texts.length) {   // só mensagens novas, nunca o histórico ao abrir a página
        clearTimeout(speakTimer.current);
        const msg = texts[texts.length - 1].text;
        speakTimer.current = setTimeout(() => say(brief(msg)), 2500);   // espera o agente "respirar" e fala a última
      }
    }
    heard.current = true;
  }, [id]);

  useEffect(() => {
    if (!id) { setTask(null); return; }
    load(); loadEvents();
    api<string[]>('GET', '/api/task-models').then(setModels).catch(() => {});
    api<{ name: string; config_dir: string | null }[]>('GET', '/api/profiles').then(setProfiles).catch(() => {});
    const a = setInterval(load, 2000), b = setInterval(loadEvents, 1200);
    return () => { clearInterval(a); clearInterval(b); };
  }, [id, load, loadEvents]);
  useEffect(() => { if (task) api<Project[]>('GET', '/api/projects').then((ps) => setProject(ps.find((p) => p.id === task.project_id) ?? null)).catch(() => {}); }, [task?.project_id]); // eslint-disable-line
  useEffect(() => { if (task) document.title = `#${task.id} ${task.title} · boardvis`; }, [task?.id, task?.title]); // eslint-disable-line

  const refresh = async () => { lastJson.current = ''; await load(); await loadEvents(); };
  useAnnounce(task ? [task] : [], preview);

  const idle = !!task && ['awaiting', 'failed', 'pr_open'].includes(task.status);
  const working = task ? ({ ready: 'Na fila', running: 'Executando', reviewing: 'Revisando' } as Record<string, string>)[task.status] ?? null : null;
  const canChat = !!task && (['ready', 'running', 'reviewing', 'awaiting', 'pr_open'].includes(task.status) || (task.status === 'failed' && !!task.session_id));

  const send = async (text: string) => {
    const t = text.trim(); if ((!t && !att.ids.length) || att.busy || sending || !canChat) return;
    setSending(true);
    try { await api('POST', `/api/tasks/${id}/feedback`, { text: t, images: att.ids }); setInput(''); att.reset(); await refresh(); }
    catch (e: any) { toast(e.message, 'bad'); } finally { setSending(false); }
  };
  const dict = useDictation(
    (t) => setInput((base.current ? base.current + ' ' : '') + t),
    (t) => { const full = (base.current ? base.current + ' ' : '') + t; if (autoSend.current) send(full); else setInput(full); },
    (m) => toast(m, 'bad'),
  );

  if (task === undefined) return <div className="tp"><div className="tp-wrap"><div className="sk" style={{ height: 120 }} /></div></div>;
  if (task === null)
    return <div className="tp"><div className="hero"><h2>Tarefa não encontrada</h2><p>Ela pode ter sido excluída.</p><a className="btn primary big" href="/"><Icon name="back" />Voltar ao quadro</a></div></div>;

  const dr = draft;
  const editable = ['backlog', 'todo', 'failed', 'awaiting'].includes(task.status);
  // O modelo também pode mudar com o PR aberto: vale para os próximos ajustes pedidos no chat.
  const modelEditable = editable || task.status === 'pr_open';
  const save = async () => {
    if (!Object.keys(dr).length) return;
    await api('PATCH', `/api/tasks/${task.id}`, { title: dr.title ?? task.title, description: dr.description ?? task.description, model: dr.model ?? task.model ?? task.suggested_model });
    setDraft({});
  };
  const tabs: [Tab, string][] = [['agente', 'Agente'], ['revisao', 'Revisão'], ['codigo', 'Código'], ['sessao', 'Sessão'], ['testar', 'Testar'], ['detalhes', 'Detalhes']];
  const model = dr.model ?? task.model ?? task.suggested_model ?? models[1];
  const engineModels = models.filter((m) => engineOf(m) === engineOf(model));
  // Trocar de agente escolhe o modelo dele: no Claude, o sugerido (ou Sonnet); nos demais, o primeiro da lista.
  const pickEngine = (e: Engine) => {
    if (e === engineOf(model)) return;
    const ms = models.filter((m) => engineOf(m) === e);
    setDraft({ ...dr, model: e === 'claude' ? (task.suggested_model && ms.includes(task.suggested_model) ? task.suggested_model : ms[1] ?? ms[0]) : ms[0] });
  };

  const chat = (
    <section className="tp-chat" aria-label="Conversa">
      <Conversation events={events} working={working} />
      <form className="tp-compose" {...att.bind} onSubmit={(e) => { e.preventDefault(); send(input); }}>
        {canChat && !input && !dict.listening && (
          <div className="chips-row">{CHIPS.map((c) => <button type="button" key={c} className="btn" onClick={() => { setInput(c); box.current?.focus(); }}>{c}</button>)}</div>
        )}
        <div className={`composer${dict.listening ? ' listening' : ''}${att.over ? ' drop' : ''}`}>
          <AttachStrip a={att} />
          <textarea ref={box} className="c-text" rows={1} value={input} disabled={!canChat || sending} onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(input); } }}
            placeholder={!canChat ? (['backlog', 'todo'].includes(task.status) ? 'Execute a tarefa para poder pedir ajustes' : 'Use “Tentar de novo” para continuar') : dict.listening ? 'Estou ouvindo…' : 'Peça um ajuste… ex.: deixe o botão maior'}
            aria-label="Pedir um ajuste ao agente" />
          <div className="c-bar">
            <span className="c-hint">
              {dict.listening ? <><span className="sd bad" />Ouvindo… fale agora</>
                : working ? 'O agente está trabalhando: seu pedido entra na fila e é aplicado em seguida.'
                : task.status === 'pr_open' ? 'O PR já está aberto: os ajustes vão para a mesma branch.'
                : 'Enter envia · cole ou arraste prints'}
            </span>
            <AttachButton a={att} disabled={!canChat || sending} />
            {canDictate && canChat && (
              <button type="button" className={`btn icon mic${dict.listening ? ' on' : ''}`} aria-pressed={dict.listening} aria-label={dict.listening ? 'Parar de ouvir' : 'Falar o ajuste'}
                onClick={() => { if (dict.listening) dict.stop(); else { base.current = input.trim(); dict.start(); } }}><Icon name={dict.listening ? 'stop' : 'mic'} /></button>
            )}
            <button type="submit" className="btn primary icon" aria-label="Enviar ajuste" disabled={!canChat || sending || att.busy || (!input.trim() && !att.ids.length)}><Icon name="send" /></button>
          </div>
        </div>
      </form>
    </section>
  );

  const dot = (k: Tab) =>
    k === 'agente' && working ? <span className={`sd ${task.status === 'reviewing' ? 'rev' : 'run'}`} aria-label={working} />
    : k === 'revisao' && task.status === 'awaiting' ? <span className="sd acc" aria-label="aguardando você" />
    : k === 'testar' && preview?.taskId === task.id ? <span className="sd ok" aria-label="teste ativo" /> : null;
  const tabBar = (
    <div className="tp-tabbar">
      <div className="tabs tp-tabs" role="tablist" aria-label="Seções da tarefa">
        {tabs.map(([k, label]) => (
          <button key={k} className="tab" role="tab" id={`tab-${k}`} aria-selected={tab === k} aria-controls="tp-panel" onClick={() => setTab(k)}>{label}{dot(k)}</button>
        ))}
      </div>
    </div>
  );
  const pane = (
      <div className="tp-pane" role="tabpanel" id="tp-panel" aria-labelledby={`tab-${tab}`}>
        {tab === 'revisao' && <ReviewSummary t={task} />}
        {tab === 'codigo' && <DiffTab id={task.id} version={`${task.status}|${task.cycles}`} />}
        {tab === 'sessao' && project && <SessionPanel task={task} project={project} profile={profiles.find((p) => p.name === project.profile) ?? null} />}
        {tab === 'testar' && project && <PreviewPanel task={task} project={project} preview={preview} onChanged={refresh} />}
        {tab === 'detalhes' && (
          <>
            <div className="field"><label htmlFor="f-title">Título</label>
              <input id="f-title" className="input" disabled={!editable} value={dr.title ?? task.title} onChange={(e) => setDraft({ ...dr, title: e.target.value })} /></div>
            <div className="field"><label htmlFor="f-desc">O que o agente deve fazer</label>
              <AutoGrow id="f-desc" className="input grow" disabled={!editable} value={dr.description ?? task.description} onChange={(e) => setDraft({ ...dr, description: e.target.value })} /></div>
            <div className="field"><span className="lbl">Agente</span>
              <div className="seg" role="radiogroup" aria-label="Agente">
                {ENGINES.filter(([e]) => models.some((m) => engineOf(m) === e)).map(([e, label]) => (
                  <label key={e}><input type="radio" name="engine" value={e} checked={engineOf(model) === e} disabled={!modelEditable} onChange={() => pickEngine(e)} /><span>{label}</span></label>
                ))}
              </div>
            </div>
            {engineModels.length > 1 && (
              <div className="field"><span className="lbl">Modelo</span>
                <div className="seg" role="radiogroup" aria-label="Modelo">
                  {engineModels.map((m) => <label key={m}><input type="radio" name="model" value={m} checked={model === m} disabled={!modelEditable} onChange={() => setDraft({ ...dr, model: m })} /><span>{modelShort(m)}{m === task.suggested_model ? ' ✦' : ''}</span></label>)}
                </div>
              </div>
            )}
            <div className="field">
              {task.status === 'pr_open' && <p className="help">Com o PR aberto, o modelo escolhido vale para os próximos ajustes pedidos no chat. O novo agente continua a partir da branch, sem refazer o trabalho.</p>}
              {engineOf(model) === 'grok' && <p className="help">Roda pelo CLI do Grok, com o login do próprio <code>grok</code>: o perfil do projeto não se aplica e o custo em dólar não é medido. A revisão do código continua sendo feita pelo Claude.</p>}
              {engineOf(model) === 'agy' && <p className="help">Roda pelo CLI do Antigravity (<code>agy</code>), com o login da sua conta Google: o perfil do projeto não se aplica e o custo em dólar não é medido. Há limite de uso do plano (veja com <code>agy usage</code>). Comandos fora da lista permitida são negados e a revisão do código continua sendo do Claude.</p>}
              {task.suggestion_reason && <div className="suggest"><Icon name="spark" /><span><b>Sugestão: {modelName(task.suggested_model)}. </b>{task.suggestion_reason}</span></div>}
            </div>
            <div className="field att-gallery"><span className="lbl">Imagens</span>
              <Thumbs images={task.images ?? []} onRemove={async (uid) => { await api('DELETE', `/api/tasks/${task.id}/images/${uid}`); await refresh(); }} />
              <div className="help">{(task.images ?? []).length ? 'O agente abre estas imagens ao executar (e a revisão também).' : 'Anexe prints e referências: o agente abre as imagens ao executar.'}</div>
              <div><DetailsAttach taskId={task.id} onDone={refresh} /></div>
            </div>
            {task.error && <div className="panel bad"><h3><Icon name="alert" />O que deu errado</h3><div className="sum">{task.error}</div></div>}
            {modelEditable && <div><ActionButton className="btn" onAction={async () => { await save(); await refresh(); toast('Salvo.'); }}>Salvar alterações</ActionButton></div>}
          </>
        )}
      </div>
  );

  return (
    <div className="tp">
      <header className="tp-head">
        <a className="btn ghost" href="/" aria-label="Voltar ao quadro"><Icon name="back" />Quadro</a>
        <div className="tp-title">
          <h1>{task.title}</h1>
          <div className="d-sub">
            <span className="tag mono">#{task.id}</span>
            <span className={`tag ${statusTone(task.status)}`}>{STATUS_TXT[task.status]}</span>
            <span className="tag acc">{modelName(task.model)}</span>
            {task.cycles > 0 && project && <span className="tag">ciclo {task.cycles}/{project.max_cycles}</span>}
            {task.branch && <span className="tag mono"><Icon name="branch" />{task.branch}</span>}
            {project && (
              <button className="tag mono tag-btn" title="Sessão do Claude desta tarefa. Toque para ver os detalhes." onClick={() => setTab('sessao')}>
                <Icon name="cpu" />{project.profile} · {task.session_id ? `sessão ${task.session_id.slice(0, 8)}` : 'sem sessão'}
              </button>
            )}
          </div>
        </div>
        <div className="tp-actions">
          {task.status === 'backlog' && (
            <ActionButton className="btn big primary" icon="plus" onAction={async () => { await save(); await api('POST', `/api/tasks/${task.id}/move`, { to: 'todo' }); await refresh(); toast('Movida para “Para fazer”.'); }}>Mover para “Para fazer”</ActionButton>)}
          {task.status === 'todo' && (
            <ActionButton className="btn big" icon="lock" onAction={async () => { await save(); await api('POST', `/api/tasks/${task.id}/move`, { to: 'backlog' }); await refresh(); toast('Voltou para o backlog.'); }}>Voltar ao backlog</ActionButton>)}
          {['todo', 'failed'].includes(task.status) && (
            <ActionButton className="btn big primary" icon={task.status === 'failed' ? 'retry' : 'play'} onAction={async () => { await save(); await api('POST', `/api/tasks/${task.id}/run`); await refresh(); toast('Tarefa na fila.'); }}>
              {task.status === 'failed' ? 'Tentar de novo' : 'Executar'}</ActionButton>)}
          {['ready', 'running', 'reviewing'].includes(task.status) && (
            <ActionButton className="btn big danger" icon="stop" onAction={async () => { await api('POST', `/api/tasks/${task.id}/cancel`); await refresh(); }}>Cancelar</ActionButton>)}
          {task.status === 'awaiting' && (
            <ActionButton className="btn big ok" icon="check" onAction={async () => { const r = await api('POST', `/api/tasks/${task.id}/approve`); toast(task.pr_url ? 'PR atualizado.' : 'PR aberto.', 'ok', r.url); await refresh(); }}>
              {task.pr_url ? 'Está bom, atualizar PR' : 'Está bom, abrir PR'}</ActionButton>)}
          <VoiceToggle />
          {task.pr_url && <a className="btn big" href={task.pr_url} target="_blank" rel="noopener"><Icon name="link" />Ver PR</a>}
          {task.archived_at
            ? <ActionButton className="btn big" icon="back" onAction={async () => { await api('POST', `/api/tasks/${task.id}/unarchive`); await refresh(); toast('Tarefa desarquivada.'); }}>Desarquivar</ActionButton>
            : ['backlog', 'todo', 'awaiting', 'pr_open', 'failed'].includes(task.status) && <ActionButton className="btn big" icon="archive" onAction={async () => { await api('POST', `/api/tasks/${task.id}/archive`); location.href = '/'; }}>Arquivar</ActionButton>}
          <button className="btn big danger" onClick={() => setConfirmDel(true)} aria-label="Excluir tarefa"><Icon name="trash" /></button>
        </div>
      </header>
      <div className="tp-step"><Stepper t={task} /></div>
      {task.archived_at && <div className="tp-archived" role="status"><Icon name="archive" />Esta tarefa está arquivada e fora do quadro. Desarquive para continuar.</div>}
      {tabBar}
      <div className="tp-body">{tab === 'agente' ? chat : pane}</div>
      {confirmDel && <ConfirmDialog title="Excluir esta tarefa?" text="O worktree e o histórico serão removidos. Isso não pode ser desfeito." label="Excluir" onClose={() => setConfirmDel(false)}
        onConfirm={async () => { await api('DELETE', `/api/tasks/${task.id}`); location.href = '/'; }} />}
    </div>
  );
}

/** Textarea que cresce com o conteúdo: nunca tem rolagem interna. */
/** Botão que envia imagens direto para a tarefa (aba Detalhes). */
function DetailsAttach({ taskId, onDone }: { taskId: number; onDone: () => Promise<void> }) {
  const toast = useToast();
  const a = useAttachments();
  const sent = useRef(false);
  useEffect(() => {
    if (!a.items.length || a.busy || sent.current) return;
    sent.current = true;
    api('POST', `/api/tasks/${taskId}/images`, { ids: a.ids }).then(onDone).catch((e: any) => toast(e.message, 'bad')).finally(() => { a.reset(); sent.current = false; });
  }, [a.items.length, a.busy]); // eslint-disable-line react-hooks/exhaustive-deps
  return <div {...a.bind} className={a.over ? 'composer drop' : undefined}><AttachButton a={a} label="Adicionar imagem" /><AttachStrip a={a} /></div>;
}

function AutoGrow(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = () => { const el = ref.current; if (el) { el.style.height = 'auto'; el.style.height = `${el.scrollHeight + 2}px`; } };
  useLayoutEffect(fit, [props.value]);
  useEffect(() => { window.addEventListener('resize', fit); return () => window.removeEventListener('resize', fit); }, []);
  return <textarea ref={ref} rows={3} {...props} />;
}

export default function TaskPage() { return <ToastProvider><Page /></ToastProvider>; }
