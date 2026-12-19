import { useEffect, useRef, useState } from 'react';
import { api, type Preview, type Project, type Task, type TaskEvent } from '../lib/api';
import { engineOf, modelName, usd } from '../lib/domain';
import { Thumbs } from './Attach';
import { ActionButton } from './ActionButton';
import { Icon } from './Icon';
import { useToast } from './Toasts';
import { canSpeak, speak, stopSpeaking } from '../lib/speech';
import { useSpeechState } from '../lib/tts';
import { plain } from '../lib/voice';

// ---------- progresso ----------
export function Stepper({ t }: { t: Task }) {
  const steps = ['Executar', 'Revisar', 'Sua aprovação', 'PR'];
  const at = ({ backlog: -1, todo: -1, ready: 0, running: 0, reviewing: 1, awaiting: 2, pr_open: 4, failed: t.cycles > 0 ? 1 : 0 } as Record<string, number>)[t.status];
  return (
    <ol className="stepper" aria-label="Progresso">
      {steps.map((s, i) => {
        let cls = '';
        if (t.status === 'failed') cls = i < at ? 'done' : i === at ? 'err' : '';
        else cls = i < at ? 'done' : i === at ? `cur ${t.status === 'reviewing' ? 'rev' : t.status === 'awaiting' ? 'acc' : ''}` : '';
        return <li key={s} className={cls} aria-current={cls.startsWith('cur') ? 'step' : undefined}>{s}</li>;
      })}
    </ol>
  );
}

// ---------- conversa (eventos da tarefa como chat) ----------
type Item =
  | { kind: 'user' | 'phase' | 'text' | 'error'; id: number; text: string; ts: string; images?: string[] }
  | { kind: 'tools'; id: number; lines: string[] };

function build(events: TaskEvent[]): Item[] {
  const out: Item[] = [];
  for (const e of events) {
    if (e.kind === 'tool') {
      const last = out[out.length - 1];
      if (last?.kind === 'tools') last.lines.push(e.text); else out.push({ kind: 'tools', id: e.id, lines: [e.text] });
    } else if (['user', 'phase', 'text', 'error'].includes(e.kind)) {
      let images: string[] = []; try { images = e.images ? JSON.parse(e.images) : []; } catch { /* ignora */ }
      out.push({ kind: e.kind as any, id: e.id, text: e.text, ts: e.ts, images });
    }
  }
  return out;
}
const hhmm = (ts: string) => new Date(ts.replace(' ', 'T') + 'Z').toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

export function Conversation({ events, working }: { events: TaskEvent[]; working: string | null }) {
  const box = useRef<HTMLDivElement>(null);
  const items = build(events);
  const stick = useRef(true);
  useEffect(() => { const el = box.current; if (el && stick.current) el.scrollTop = el.scrollHeight; }, [events.length, working]);
  return (
    <div className="msgs" ref={box} role="log" aria-live="polite" aria-label="Conversa com o agente"
      onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 60; }}>
      {items.length === 0 && <div className="empty-lane">Quando o agente começar, o que ele faz aparece aqui. Depois você pede ajustes por este chat.</div>}
      {items.map((it) => {
        if (it.kind === 'phase') return <div className="m-phase" key={it.id}><span>{it.text}</span></div>;
        if (it.kind === 'tools')
          return <details className="m-tools" key={it.id}><summary>{it.lines.length} {it.lines.length === 1 ? 'ação' : 'ações'} do agente</summary>{it.lines.map((l, i) => <div key={i}>› {l}</div>)}</details>;
        if (it.kind === 'user') return <div className="bub user" key={it.id}>{!!it.images?.length && <Thumbs images={it.images.map((id) => ({ id, name: 'imagem anexada' }))} />}<div className="bub-t">{it.text}</div><span className="m-time">{hhmm(it.ts)}</span></div>;
        if (it.kind === 'error') return <div className="bub assistant err" key={it.id}><div className="bub-t">{it.text}</div></div>;
        return <div className="bub assistant" key={it.id}><span className="m-who">Agente</span><div className="bub-t">{it.text}</div><div className="m-foot"><span className="m-time">{hhmm(it.ts)}</span>
          {canSpeak && <ListenButton id={String(it.id)} text={it.text} />}</div></div>;
      })}
      {working && <div className="bub assistant"><div className="bub-t think"><span className={`sd ${working === 'Revisando' ? 'rev' : 'run'}`} />{working}…</div></div>}
    </div>
  );
}

// ---------- sessão do Claude ----------
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;   // aspas simples seguras para shell

function CopyRow({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  const toast = useToast();
  return (
    <div className="kv">
      <span className="k">{label}</span>
      <span className={`v${mono ? ' mono' : ''}`}>{value}</span>
      <button className="btn icon mini-icon" aria-label={`Copiar ${label}`} onClick={() => { navigator.clipboard?.writeText(value); toast('Copiado.'); }}><Icon name="copy" /></button>
    </div>
  );
}

export function SessionPanel({ task, project, profile }: { task: Task; project: Project; profile: { name: string; config_dir: string | null } | null }) {
  const live = ['ready', 'running', 'reviewing'].includes(task.status);
  const configDir = profile?.config_dir ?? null;
  const engine = engineOf(task.session_model ?? task.model);   // quem criou a sessão (a retomada tem que ser no mesmo CLI)
  const cmd = task.session_id && task.worktree
    ? `cd ${sq(task.worktree)} && ${engine === 'claude' && configDir ? `CLAUDE_CONFIG_DIR=${sq(configDir)} ` : ''}${engine === 'agy' ? 'agy' : engine === 'grok' ? 'grok' : 'claude'} --resume ${task.session_id}`
    : null;
  return (
    <>
      <div className="panel">
        <h3><Icon name="cpu" />Quem está executando</h3>
        {engine === 'grok'
          ? <div className="kv"><span className="k">Agente</span><span className="v"><b>Grok (CLI <span className="mono">grok</span>)</b><span className="faint"> · login do grok.com, sem perfil do Claude Code</span></span></div>
          : engine === 'agy'
          ? <div className="kv"><span className="k">Agente</span><span className="v"><b>Antigravity (CLI <span className="mono">agy</span>)</b><span className="faint"> · login Google, sem perfil do Claude Code</span></span></div>
          : <div className="kv"><span className="k">Claude Code</span><span className="v"><b>{project.profile}</b>{configDir ? <span className="mono faint"> · {configDir}</span> : <span className="faint"> · padrão (~/.claude)</span>}</span></div>}
        <div className="kv"><span className="k">Modelo (executa)</span><span className="v"><span className="tag acc">{modelName(task.model)}</span></span></div>
        <div className="kv"><span className="k">Modelo (revisa)</span><span className="v"><span className="tag">{modelName(project.reviewer_model)}</span></span></div>
        <div className="kv"><span className="k">Custo acumulado</span><span className="v mono">{task.cost_usd > 0 ? usd(task.cost_usd) : '—'}</span></div>
      </div>

      <div className="panel">
        <h3><span className={`sd ${live ? 'run' : task.session_id ? 'ok' : ''}`} />Sessão do agente {live ? '(em uso agora)' : task.session_id ? '(parada)' : ''}</h3>
        {task.session_id
          ? <CopyRow label="ID da sessão" value={task.session_id} />
          : <p className="help">{live ? 'O agente ainda está iniciando. O ID aparece em instantes.' : 'Ainda não há sessão: ela é criada na primeira execução.'}</p>}
        {task.review_session_id && <CopyRow label="Sessão do revisor" value={task.review_session_id} />}
        {task.worktree && <CopyRow label="Pasta de trabalho" value={task.worktree} />}
        {task.branch && <CopyRow label="Branch" value={task.branch} />}
      </div>

      {cmd && (
        <div className="panel">
          <h3><Icon name="send" />Continuar no seu terminal</h3>
          <p className="help">Abre a mesma conversa do agente, com todo o contexto desta tarefa.</p>
          <pre className="metro-log cmd">{cmd}</pre>
          <div className="row-actions"><CopyButton value={cmd} /></div>
          {live && <div className="suggest" style={{ marginTop: 12 }}><Icon name="alert" /><span>O agente está trabalhando agora. Espere terminar antes de retomar no terminal, para não ter duas pontas escrevendo na mesma conversa.</span></div>}
        </div>
      )}
    </>
  );
}
function CopyButton({ value }: { value: string }) {
  const toast = useToast();
  return <button className="btn" onClick={() => { navigator.clipboard?.writeText(value); toast('Comando copiado.'); }}><Icon name="copy" />Copiar comando</button>;
}

// ---------- revisão ----------
export function ReviewSummary({ t }: { t: Task }) {
  const r = t.review;
  if (!r) return <div className="empty-lane">{['backlog', 'todo'].includes(t.status) ? 'A revisão aparece depois que o agente executar.' : 'Aguardando a revisão automática…'}</div>;
  return (
    <>
      <div className={`panel ${r.approved ? 'ok' : 'bad'}`}><h3><Icon name={r.approved ? 'check' : 'alert'} />{r.approved ? 'Revisão aprovada' : 'Revisão reprovada'}</h3><div className="sum">{r.summary}</div></div>
      {!!r.checks?.length && <div className="panel"><h3>O que foi verificado</h3><ul className="list">{r.checks.map((c, i) => <li key={i}>{c}</li>)}</ul></div>}
      {!!r.issues?.length && (
        <div className="panel"><h3>Pontos de atenção</h3>
          <ul className="list">{r.issues.map((i, k) => (
            <li key={k}><span className={`tag ${i.severity === 'blocker' ? 'bad' : ''}`}>{i.severity === 'blocker' ? 'bloqueia' : 'menor'}</span>
              <span>{i.file && <><span className="f">{i.file}</span> — </>}{i.description}</span></li>
          ))}</ul>
        </div>
      )}
    </>
  );
}

// ---------- código ----------
type DiffFile = { name: string; lines: string[]; add: number; del: number };
function parseDiff(txt: string): DiffFile[] {
  const files: DiffFile[] = []; let cur: DiffFile | null = null;
  for (const line of txt.split('\n')) {
    if (line.startsWith('diff --git')) { cur = { name: line.split(' b/').pop()!, lines: [], add: 0, del: 0 }; files.push(cur); continue; }
    if (!cur || /^(index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(line)) continue;
    if (line.startsWith('+')) cur.add++; else if (line.startsWith('-')) cur.del++;
    cur.lines.push(line);
  }
  return files;
}
export function DiffTab({ id, version }: { id: number; version: string }) {
  const [files, setFiles] = useState<DiffFile[] | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(`/api/tasks/${id}/diff`).then((r) => r.text()).catch(() => '').then((t) => alive && setFiles(parseDiff(t)));
    return () => { alive = false; };
  }, [id, version]);
  if (!files) return <div className="sk" />;
  if (!files.length) return <div className="empty-lane">Ainda não há alterações de código.</div>;
  return (
    <>
      {files.map((f) => (
        <details className="diff-file" open key={f.name}>
          <summary><span className="nm">{f.name}</span><span className="add">+{f.add}</span><span className="del">−{f.del}</span></summary>
          <div className="diff-code">{f.lines.map((l, i) => <div key={i} className={l.startsWith('+') ? 'a' : l.startsWith('-') ? 'd' : l.startsWith('@@') ? 'h' : ''}>{l || ' '}</div>)}</div>
        </details>
      ))}
    </>
  );
}

// ---------- testar a funcionalidade (hoje: app mobile via Expo Go) ----------
const PREVIEW_STEPS: Record<string, string> = {
  preparing: 'Preparando a pasta de trabalho…', installing: 'Instalando dependências (só na primeira vez, pode levar um pouco)…',
  starting: 'Iniciando o Metro…', stopping: 'Parando…',
};
export function PreviewPanel({ task, project, preview, onChanged }: { task: Task; project: Project; preview: Preview | null; onChanged: () => Promise<void> }) {
  const toast = useToast();
  const [showLog, setShowLog] = useState(false);
  const canTest = !!task.worktree && ['running', 'reviewing', 'awaiting', 'pr_open', 'failed'].includes(task.status);   // dá para testar enquanto o agente trabalha
  const busy = task.status === 'running' || task.status === 'reviewing';

  if (!project.preview_command)
    return (
      <div className="panel">
        <h3><Icon name="play" />Testar a funcionalidade</h3>
        <p className="help">Este projeto ainda não sabe como subir o app para teste. Posso procurar o comando sozinho (Expo/Metro) olhando o <code>package.json</code> do projeto.</p>
        <div style={{ marginTop: 12 }}>
          <ActionButton className="btn primary big" icon="spark" onAction={async () => { await api('POST', `/api/projects/${project.id}/detect-preview`); location.reload(); }}>Configurar automaticamente</ActionButton>
        </div>
        <p className="help">Se não achar, informe o comando em Ajustes do projeto, por exemplo <code>pnpm mobile:start --port {'{port}'}</code>.</p>
      </div>
    );

  if (preview && preview.taskId !== task.id)
    return <div className="panel"><h3><Icon name="phone" />Outro teste está ativo</h3><p className="help">A tarefa #{preview.taskId} está usando a pasta principal. Pare aquele teste para iniciar este.</p>
      <a className="btn" href={`/tarefa/?id=${preview.taskId}&tab=testar`}>Ir para a tarefa #{preview.taskId}</a></div>;

  if (!preview)
    return (
      <div className="panel">
        <h3><Icon name="play" />Testar a funcionalidade</h3>
        <p className="sum">O app sobe <b>direto da pasta de trabalho do agente</b>. Você escaneia o QR code com o Expo Go e vai vendo a tarefa ficar pronta: o que ele edita aparece no celular sozinho (Fast Refresh).</p>
        <ul className="list"><li>Você pode testar <b>enquanto o agente trabalha</b>. Pedir ajustes não interrompe o teste.</li><li>Sua pasta principal do projeto não é alterada.</li><li>Na primeira vez, as dependências são instaladas na pasta de trabalho (alguns minutos).</li></ul>
        <div style={{ marginTop: 12 }}>
          <ActionButton className="btn primary big" icon="phone" onAction={async () => { await api('POST', `/api/tasks/${task.id}/preview`); await onChanged(); }}>
            {canTest ? (busy ? 'Iniciar teste ao vivo' : 'Iniciar teste') : 'Disponível quando o agente começar'}
          </ActionButton>
        </div>
        {!canTest && <p className="help">A pasta de trabalho só existe depois que o agente começa a executar.</p>}
      </div>
    );

  const working = PREVIEW_STEPS[preview.status];
  return (
    <>
      {working && <div className="panel"><h3><span className="sd run" />{working}</h3></div>}
      {preview.status === 'ready' && preview.qr && (
        <div className="panel qr-panel">
          <h3><Icon name="phone" />Escaneie com o Expo Go</h3>
          <div className="qr" role="img" aria-label={`QR code para ${preview.url}`} dangerouslySetInnerHTML={{ __html: preview.qr }} />
          <div className="qr-url"><code>{preview.url}</code>
            <button className="btn icon" aria-label="Copiar endereço" onClick={() => { navigator.clipboard?.writeText(preview.url!); toast('Endereço copiado.'); }}><Icon name="copy" /></button></div>
          <p className="help">Abra o Expo Go, toque em “Scan QR code” e aponte para o código. {preview.url?.includes('//100.') ? 'O celular precisa estar conectado ao mesmo Tailscale deste computador.' : 'O celular precisa alcançar este computador na rede.'}</p>
        </div>
      )}
      {busy && preview.status === 'ready' && <div className="panel"><h3><span className="sd run" />O agente ainda está trabalhando</h3><div className="sum">Mantenha o Expo Go aberto: as mudanças chegam sozinhas. Se algo parecer pela metade, é porque ele ainda não terminou.</div></div>}
      {preview.warnings.map((w, i) => <div className="panel warn" key={i}><h3><Icon name="alert" />Atenção</h3><div className="sum">{w}</div></div>)}
      {preview.error && <div className="panel bad"><h3><Icon name="alert" />Problema</h3><div className="sum">{preview.error}</div></div>}
      <div className="row-actions">
        <ActionButton className="btn big danger" icon="stop" onAction={async () => { await api('DELETE', '/api/preview'); await onChanged(); toast('Teste parado.'); }}>Parar teste</ActionButton>
        <button className="btn" onClick={() => setShowLog((v) => !v)}>{showLog ? 'Ocultar log' : 'Ver log do Metro'}</button>
      </div>
      {showLog && <pre className="metro-log">{preview.log.join('\n') || '(sem saída ainda)'}</pre>}
    </>
  );
}

/** Ouvir / Gerando voz… / Parar — só a mensagem clicada muda de estado. */
function ListenButton({ id, text }: { id: string; text: string }) {
  const sp = useSpeechState();
  const mine = sp.tag === id ? sp.phase : 'idle';
  return (
    <button className={`btn ghost m-listen ${mine}`} aria-live="polite" aria-label={mine === 'idle' ? 'Ouvir esta mensagem' : mine === 'loading' ? 'Gerando a voz, toque para cancelar' : 'Parar de ouvir'}
      onClick={() => (mine === 'idle' ? speak(plain(text), id) : stopSpeaking())}>
      <Icon name={mine === 'idle' ? 'volume' : 'stop'} />
      {mine === 'idle' ? 'Ouvir' : mine === 'loading' ? <>Gerando voz<span className="dots" aria-hidden="true"><i /><i /><i /></span></> : 'Parar'}
    </button>
  );
}
