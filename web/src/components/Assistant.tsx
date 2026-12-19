import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { api, type Project } from '../lib/api';
import { modelName } from '../lib/domain';
import { canDictate, canSpeak, speak, stopSpeaking, useDictation } from '../lib/speech';
import { ActionButton } from './ActionButton';
import { AttachButton, AttachStrip, Thumbs, useAttachments } from './Attach';
import { Icon } from './Icon';
import { useToast } from './Toasts';

type Dest = 'backlog' | 'todo' | 'run';
type Draft = { title: string; description: string; model: string; reason: string; destination: Dest };
const DEST_LABEL: Record<Dest, string> = { backlog: 'Backlog', todo: 'Para fazer', run: 'Executar agora' };
const CREATE_LABEL: Record<Dest, string> = { backlog: 'Criar no backlog', todo: 'Criar em “Para fazer”', run: 'Criar e executar' };
type Ref = { taskId: number; title: string; status: string; verdict: 'pronta' | 'bloqueada' | 'info'; note: string };
type Act = { type: 'move' | 'run'; taskId: number; to?: 'backlog' | 'todo'; title: string; reason: string };
type Msg = { role: 'user' | 'assistant'; text: string; images?: { id: string; name: string }[]; tasks?: Draft[]; refs?: Ref[]; actions?: Act[]; created?: number[]; applied?: number[]; error?: boolean };
const actLabel = (a: Act) => (a.type === 'run' ? `Executar #${a.taskId}` : `Mover #${a.taskId} para ${a.to === 'todo' ? '“Para fazer”' : 'o backlog'}`);

const STARTERS = ['Quais tarefas já dão para fazer?', 'O que está esperando minha revisão?', 'Quebrar uma ideia em tarefas pequenas'];
const pref = (k: string, d: boolean) => { try { const v = localStorage.getItem(`boardvis.${k}`); return v == null ? d : v === '1'; } catch { return d; } };
const setPref = (k: string, v: boolean) => { try { localStorage.setItem(`boardvis.${k}`, v ? '1' : '0'); } catch { /* ignora */ } };


// ---------- posição do botão flutuante (lado + altura), salva no navegador ----------
type Pos = { side: 'left' | 'right'; bottom: number };
const FAB = 60, EDGE = 20;
const loadPos = (): Pos => {
  try { const p = JSON.parse(localStorage.getItem('boardvis.fab') || ''); if ((p.side === 'left' || p.side === 'right') && typeof p.bottom === 'number') return p; } catch { /* usa o padrão */ }
  return { side: 'right', bottom: 24 };
};
const clampBottom = (b: number) => Math.max(EDGE, Math.min(b, window.innerHeight - FAB - EDGE));

export function Assistant({ project, onCreated }: { project: Project; onCreated: () => Promise<void> }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [readAloud, setReadAloud] = useState(() => pref('readAloud', false));
  const [autoSend, setAutoSend] = useState(() => pref('autoSend', true));
  const [confirmClear, setConfirmClear] = useState(false);
  const att = useAttachments();
  const epoch = useRef(0);   // muda ao limpar: respostas de uma conversa antiga são descartadas
  const [unread, setUnread] = useState(0);   // respostas que chegaram com o painel fechado
  const [pos, setPos] = useState<Pos>(loadPos);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const gesture = useRef<{ sx: number; sy: number; left: number; top: number; moved: boolean } | null>(null);
  const suppressUntil = useRef(0);
  const log = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const baseText = useRef('');
  const msgsRef = useRef(msgs); msgsRef.current = msgs;
  const openRef = useRef(open); openRef.current = open;
  const projectRef = useRef(project.id); projectRef.current = project.id;
  const prefs = useRef({ readAloud, autoSend }); prefs.current = { readAloud, autoSend };

  // Trocar de projeto começa uma conversa nova (o contexto é o repositório do projeto).
  useEffect(() => { setMsgs([]); setInput(''); att.reset(); setUnread(0); stopSpeaking(); }, [project.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // Rola para o fim ao abrir o painel (ele só existe no DOM aberto) e a cada mensagem nova. LayoutEffect evita o "pulo" visível.
  useLayoutEffect(() => { const el = log.current; if (el) el.scrollTop = el.scrollHeight; }, [open, msgs, busy]);
  useEffect(() => { if (open) { setUnread(0); box.current?.focus(); } else stopSpeaking(); }, [open]);

  const place = (next: Pos) => {
    const p = { side: next.side, bottom: clampBottom(next.bottom) };
    setPos(p);
    try { localStorage.setItem('boardvis.fab', JSON.stringify(p)); } catch { /* ignora */ }
  };
  useEffect(() => { const f = () => setPos((p) => ({ ...p, bottom: clampBottom(p.bottom) })); window.addEventListener('resize', f); return () => window.removeEventListener('resize', f); }, []);

  const onDown = (e: RPointerEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    gesture.current = { sx: e.clientX, sy: e.clientY, left: r.left, top: r.top, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: RPointerEvent<HTMLButtonElement>) => {
    const g = gesture.current; if (!g) return;
    const dx = e.clientX - g.sx, dy = e.clientY - g.sy;
    if (!g.moved && Math.hypot(dx, dy) < 6) return;   // abaixo do limiar é um toque, não um arrasto
    g.moved = true;
    setDrag({ x: Math.max(8, Math.min(g.left + dx, window.innerWidth - FAB - 8)), y: Math.max(8, Math.min(g.top + dy, window.innerHeight - FAB - 8)) });
  };
  const onUp = (e: RPointerEvent<HTMLButtonElement>) => {
    const g = gesture.current; gesture.current = null;
    if (!g?.moved) return;
    suppressUntil.current = Date.now() + 350;   // o click que o navegador dispara após o arrasto não abre o painel
    const x = g.left + (e.clientX - g.sx), y = g.top + (e.clientY - g.sy);
    place({ side: x + FAB / 2 < window.innerWidth / 2 ? 'left' : 'right', bottom: window.innerHeight - (y + FAB) });
    setDrag(null);
  };
  const onFabKey = (e: React.KeyboardEvent) => {   // alternativa ao arrasto (WCAG 2.5.7)
    if (!e.shiftKey) return;
    const k = e.key;
    if (k === 'ArrowLeft') place({ ...pos, side: 'left' });
    else if (k === 'ArrowRight') place({ ...pos, side: 'right' });
    else if (k === 'ArrowUp') place({ ...pos, bottom: pos.bottom + 48 });
    else if (k === 'ArrowDown') place({ ...pos, bottom: pos.bottom - 48 });
    else return;
    e.preventDefault();
  };

  const send = async (text: string) => {
    const t = text.trim() || (att.ids.length ? 'Veja as imagens anexadas.' : '');
    if (!t || busy || att.busy) return;
    stopSpeaking();
    const next: Msg[] = [...msgsRef.current, { role: 'user', text: t, images: att.images.length ? att.images : undefined }];
    setMsgs(next); setInput(''); att.reset(); setBusy(true);
    const pid = projectRef.current;
    const myEpoch = epoch.current;
    try {
      const r = await api<{ reply: string; tasks: Draft[]; refs: Ref[]; actions: Act[] }>('POST', '/api/assistant', { project_id: pid, messages: next.map((m) => ({ role: m.role, text: m.text, images: m.images?.map((i) => i.id) })) });
      if (projectRef.current !== pid || epoch.current !== myEpoch) return;
      setMsgs((s) => [...s, { role: 'assistant', text: r.reply, tasks: r.tasks, refs: r.refs, actions: r.actions, created: [], applied: [] }]);
      if (!openRef.current) setUnread((n) => n + 1);   // terminou de pensar com o painel fechado: avisa no botão
      if (prefs.current.readAloud) speak(r.reply);
    } catch (e: any) {
      if (epoch.current !== myEpoch) return;
      setMsgs((s) => [...s, { role: 'assistant', text: e.message || 'Não consegui responder.', error: true }]);
      if (!openRef.current) setUnread((n) => n + 1);
    } finally { if (epoch.current === myEpoch) setBusy(false); }
  };

  const dictation = useDictation(
    (t) => setInput((baseText.current ? baseText.current + ' ' : '') + t),
    (t) => { const full = (baseText.current ? baseText.current + ' ' : '') + t; if (prefs.current.autoSend) send(full); else setInput(full); },
    (m) => toast(m, 'bad'),
  );
  const toggleMic = () => {
    if (dictation.listening) return dictation.stop();
    stopSpeaking(); baseText.current = input.trim(); dictation.start();
  };

  const pendingDrafts = msgs.some((m) => m.tasks?.some((_, i) => !m.created?.includes(i)));
  const clear = () => {
    epoch.current++;
    dictation.cancel(); stopSpeaking();
    setMsgs([]); setInput(''); att.reset(); setUnread(0); setBusy(false); setConfirmClear(false);
    box.current?.focus();
  };
  const onClear = () => {
    if (pendingDrafts && !confirmClear) { setConfirmClear(true); setTimeout(() => setConfirmClear(false), 4000); return; }   // 2º toque confirma
    clear();
  };

  const createTask = async (mi: number, ti: number) => {
    const d = msgs[mi].tasks![ti];
    // As imagens da conversa seguem com a tarefa criada a partir dela (o agente as abre ao executar).
    const images = [...new Set(msgs.flatMap((m) => (m.images ?? []).map((i) => i.id)))];
    await api('POST', `/api/projects/${project.id}/tasks`, { images, title: d.title, description: d.description, model: d.model, suggested_model: d.model, suggestion_reason: d.reason, dest: d.destination ?? 'backlog' });
    setMsgs((s) => s.map((m, i) => (i === mi ? { ...m, created: [...(m.created ?? []), ti] } : m)));
    await onCreated();
    toast(d.destination === 'run' ? 'Tarefa criada e na fila de execução.' : `Tarefa criada em “${DEST_LABEL[d.destination ?? 'backlog']}”.`);
  };
  const applyAction = async (mi: number, ai: number) => {
    const a = msgs[mi].actions![ai];
    if (a.type === 'move') await api('POST', `/api/tasks/${a.taskId}/move`, { to: a.to });
    else await api('POST', `/api/tasks/${a.taskId}/run`);
    setMsgs((s) => s.map((m, i) => (i === mi ? { ...m, applied: [...(m.applied ?? []), ai] } : m)));
    await onCreated();
    toast(a.type === 'run' ? `Tarefa #${a.taskId} na fila de execução.` : `Tarefa #${a.taskId} movida.`);
  };
  const applyAll = async (mi: number) => {
    const m = msgs[mi];
    for (let ai = 0; ai < m.actions!.length; ai++) if (!m.applied?.includes(ai)) await applyAction(mi, ai);   // em ordem: o "run" depende do "move"
  };
  // uma ação só pode ser aplicada depois das anteriores da mesma tarefa (ex.: mover antes de executar)
  const blockedBy = (m: Msg, ai: number) => m.actions!.some((x, i) => i < ai && x.taskId === m.actions![ai].taskId && !m.applied?.includes(i));

  const createAll = async (mi: number) => {
    const m = msgs[mi];
    for (let ti = 0; ti < m.tasks!.length; ti++) if (!m.created?.includes(ti)) await createTask(mi, ti);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); }
    if (e.key === 'Enter' && !e.shiftKey && (e.target as HTMLElement).tagName === 'TEXTAREA') { e.preventDefault(); send(input); }
  };

  if (!open)
    return (
      <button
        className={`fab ${pos.side}${drag ? ' dragging' : ''}`}
        style={drag ? { left: drag.x, top: drag.y, right: 'auto', bottom: 'auto' } : { [pos.side]: EDGE, bottom: pos.bottom }}
        aria-label={`Abrir assistente de tarefas${unread ? `. ${unread} ${unread === 1 ? 'resposta nova' : 'respostas novas'}` : busy ? '. Pensando…' : ''}. Arraste ou use Shift e as setas para mover.`}
        aria-expanded={false}
        onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => { gesture.current = null; setDrag(null); }}
        onKeyDown={onFabKey}
        onClick={() => { if (Date.now() > suppressUntil.current) setOpen(true); }}
      >
        <Icon name="bot" />
        {busy && <span className="fab-ring" aria-hidden="true" />}
        {unread > 0 && <span className="fab-badge" aria-hidden="true">{unread > 9 ? '9+' : unread}</span>}
        <span className="sr-only" role="status">{unread > 0 ? 'O assistente terminou de pensar.' : ''}</span>
      </button>
    );

  return (
    <section className={`assist ${pos.side}`} role="dialog" aria-label="Assistente de tarefas" onKeyDown={onKey}>
      <header className="a-head">
        <div className="a-title"><Icon name="bot" /><h2>Assistente</h2><span className="tag acc">{modelName(project.review_model)}</span></div>
        <div className="a-actions">
          <button className={`btn ${confirmClear ? 'danger solid' : 'ghost'}${confirmClear ? '' : ' icon'}`} disabled={!msgs.length && !input && !busy}
            aria-label={confirmClear ? 'Confirmar: limpar e perder os rascunhos não criados' : 'Limpar conversa'} title="Limpar conversa" onClick={onClear}>
            <Icon name="trash" />{confirmClear && 'Perder rascunhos?'}
          </button>
          <button className="btn ghost icon" aria-label={`Mover para o lado ${pos.side === 'right' ? 'esquerdo' : 'direito'}`} title="Trocar de lado" onClick={() => place({ ...pos, side: pos.side === 'right' ? 'left' : 'right' })}><Icon name="swap" /></button>
          <button className="btn ghost icon" aria-label="Fechar assistente" onClick={() => setOpen(false)}><Icon name="x" /></button>
        </div>
      </header>

      <div className="a-opts">
        {canSpeak && (
          <label className="chk"><input type="checkbox" checked={readAloud} onChange={(e) => { setReadAloud(e.target.checked); setPref('readAloud', e.target.checked); if (!e.target.checked) stopSpeaking(); }} /><span>Ler respostas em voz alta</span></label>
        )}
        {canDictate && (
          <label className="chk"><input type="checkbox" checked={autoSend} onChange={(e) => { setAutoSend(e.target.checked); setPref('autoSend', e.target.checked); }} /><span>Enviar ao parar de falar</span></label>
        )}
      </div>

      <div className="a-log" ref={log} role="log" aria-live="polite" aria-label="Conversa">
        {msgs.length === 0 && (
          <div className="a-empty">
            <p>Conte o que você quer fazer em {project.name}. Eu transformo em tarefas prontas para o agente, e você confirma antes de criar.</p>
            <div className="a-starters">{STARTERS.map((s) => <button key={s} className="btn" onClick={() => { setInput(s + ': '); box.current?.focus(); }}>{s}</button>)}</div>
            {!canDictate && <p className="help">Seu navegador não tem ditado por voz. Use o Chrome ou o Edge para falar com o assistente.</p>}
          </div>
        )}
        {msgs.map((m, mi) => (
          <div key={mi} className={`bub ${m.role}${m.error ? ' err' : ''}`}>
            {!!m.images?.length && <Thumbs images={m.images} />}
            <div className="bub-t">{m.text}</div>
            {!!m.refs?.length && (
              <div className="refs" aria-label="Tarefas citadas">
                {m.refs.map((r) => (
                  <a className="ref" key={r.taskId} href={`/tarefa/?id=${r.taskId}`}>
                    <span className="ref-top"><span className="ref-id">#{r.taskId}</span><span className="ref-title">{r.title}</span>
                      <span className={`tag ${r.verdict === 'pronta' ? 'ok' : r.verdict === 'bloqueada' ? 'run' : ''}`}>{r.verdict}</span></span>
                    {r.note && <span className="ref-note">{r.note}</span>}
                  </a>
                ))}
              </div>
            )}
            {!!m.actions?.length && (
              <div className="drafts">
                {m.actions.map((a, ai) => {
                  const done = m.applied?.includes(ai);
                  return (
                    <div className="draft act" key={ai}>
                      <div className="draft-h"><b>{actLabel(a)}</b></div>
                      <p className="draft-d">{a.title}</p>
                      {a.reason && <p className="help">{a.reason}</p>}
                      {done ? <span className="tag ok"><Icon name="check" />Feito</span>
                        : blockedBy(m, ai) ? <span className="help">Aplique a ação anterior primeiro.</span>
                        : <ActionButton className="btn primary" icon={a.type === 'run' ? 'play' : 'plus'} onAction={() => applyAction(mi, ai)}>{a.type === 'run' ? 'Executar' : 'Mover'}</ActionButton>}
                    </div>
                  );
                })}
                {m.actions.length > 1 && (m.applied?.length ?? 0) < m.actions.length && (
                  <ActionButton className="btn" icon="check" onAction={() => applyAll(mi)}>Aplicar todas ({m.actions.length - (m.applied?.length ?? 0)})</ActionButton>
                )}
              </div>
            )}
            {!!m.tasks?.length && (
              <div className="drafts">
                {m.tasks.map((d, ti) => {
                  const done = m.created?.includes(ti);
                  return (
                    <div className="draft" key={ti}>
                      <div className="draft-h"><b>{d.title}</b><span className="tag acc">{modelName(d.model)}</span></div>
                      <div className="draft-tags"><span className={`tag ${d.destination === 'run' ? 'run' : ''}`}>{d.destination === 'run' ? <Icon name="play" /> : d.destination === 'backlog' ? <Icon name="lock" /> : null}{DEST_LABEL[d.destination ?? 'backlog']}</span></div>
                      <p className="draft-d">{d.description}</p>
                      <p className="help">{d.reason}</p>
                      {done
                        ? <span className="tag ok"><Icon name="check" />Criada</span>
                        : <ActionButton className="btn primary" icon={d.destination === 'run' ? 'play' : 'plus'} onAction={() => createTask(mi, ti)}>{CREATE_LABEL[d.destination ?? 'backlog']}</ActionButton>}
                    </div>
                  );
                })}
                {m.tasks.length > 1 && (m.created?.length ?? 0) < m.tasks.length && (
                  <ActionButton className="btn" icon="plus" onAction={() => createAll(mi)}>Criar todas ({m.tasks.length - (m.created?.length ?? 0)})</ActionButton>
                )}
              </div>
            )}
          </div>
        ))}
        {busy && <div className="bub assistant"><div className="bub-t think"><span className="sd rev" />Pensando…</div></div>}
      </div>

      <form className="a-in" {...att.bind} onSubmit={(e) => { e.preventDefault(); send(input); }}>
        <div className={`composer${dictation.listening ? ' listening' : ''}${att.over ? ' drop' : ''}`}>
          <AttachStrip a={att} />
          <textarea ref={box} className="c-text" rows={1} value={input} onChange={(e) => setInput(e.target.value)} disabled={busy}
            placeholder={dictation.listening ? 'Estou ouvindo…' : 'Descreva a tarefa ou toque no microfone'} aria-label="Mensagem para o assistente" />
          <div className="c-bar">
            <span className="c-hint" aria-live="off">
              {dictation.listening ? <><span className="sd bad" />Ouvindo… fale agora</> : input.length > 400 ? `${input.length} caracteres` : 'Enter envia · Shift+Enter nova linha'}
            </span>
            <AttachButton a={att} disabled={busy} />
            {canDictate && (
              <button type="button" className={`btn icon mic${dictation.listening ? ' on' : ''}`} aria-pressed={dictation.listening} disabled={busy}
                aria-label={dictation.listening ? 'Parar de ouvir' : 'Falar com o assistente'} onClick={toggleMic}>
                <Icon name={dictation.listening ? 'stop' : 'mic'} />
              </button>
            )}
            <button type="submit" className="btn primary icon" aria-label="Enviar" disabled={busy || att.busy || (!input.trim() && !att.ids.length)}><Icon name="send" /></button>
          </div>
        </div>
      </form>
    </section>
  );
}
