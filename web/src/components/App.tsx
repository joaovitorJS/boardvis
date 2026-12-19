import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type Preview, type Profile, type Project, type Task } from '../lib/api';
import { engineOf, modelName } from '../lib/domain';
import { Assistant } from './Assistant';
import { Board } from './Board';
import { useAnnounce } from '../lib/voice';
import { ArchivedList } from './ArchivedList';
import { ConfirmDialog, FormDialog } from './Dialogs';
import { Sidebar } from './Sidebar';
import { ToastProvider, useToast } from './Toasts';
import { Topbar } from './Topbar';

type DialogState =
  | { kind: 'project' } | { kind: 'settings' } | { kind: 'task' } | { kind: 'profile' }
  | { kind: 'confirm'; title: string; text: string; label: string; onConfirm: () => Promise<void> };

function Shell() {
  const toast = useToast();
  const [projects, setProjects] = useState<Project[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [models, setModels] = useState<string[]>([]);
  const [taskModels, setTaskModels] = useState<string[]>([]);
  const [projectId, setProjectId] = useState<number | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [online, setOnline] = useState(true);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [tailscale, setTailscale] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const lastJson = useRef('');
  const loadRef = useRef<() => Promise<void>>(async () => {});

  const project = projects.find((p) => p.id === projectId) ?? null;

  const loadMeta = useCallback(async (select?: number) => {
    const [p, pr, m, tm] = await Promise.all([api<Project[]>('GET', '/api/projects'), api<Profile[]>('GET', '/api/profiles'), api<string[]>('GET', '/api/models'), api<string[]>('GET', '/api/task-models')]);
    setProjects(p); setProfiles(pr); setModels(m); setTaskModels(tm);
    const saved = Number(localStorage.getItem('boardvis.project')) || null;   // lembra o projeto ao voltar da página da tarefa
    setProjectId((cur) => select ?? (p.some((x) => x.id === cur) ? cur : p.some((x) => x.id === saved) ? saved : p[0]?.id ?? null));
  }, []);

  useEffect(() => { if (projectId != null) localStorage.setItem('boardvis.project', String(projectId)); }, [projectId]);
  useEffect(() => { api<{ tailscale: string | null }>('GET', '/api/network').then((n) => setTailscale(n.tailscale)).catch(() => {}); }, []);
  useEffect(() => { loadMeta().catch(() => toast('Não consegui falar com o servidor.', 'bad')); }, [loadMeta, toast]);

  // Polling das tarefas do projeto atual; só atualiza o estado se algo mudou.
  useEffect(() => {
    lastJson.current = ''; setTasks([]); setLoading(true);
    if (projectId == null) { setLoading(false); return; }
    let alive = true;
    const load = async () => {
      try {
        const [t, pv] = await Promise.all([api<Task[]>('GET', `/api/projects/${projectId}/tasks`), api<Preview | null>('GET', '/api/preview')]);
        if (!alive) return;
        setPreview(pv);
        setOnline(true); setLoading(false);
        const j = JSON.stringify(t);
        if (j !== lastJson.current) { lastJson.current = j; setTasks(t); }
      } catch { if (alive) setOnline(false); }
    };
    loadRef.current = load;
    load(); const iv = setInterval(load, 2500);
    return () => { alive = false; clearInterval(iv); };
  }, [projectId]);

  const refresh = useCallback(async () => { lastJson.current = ''; await loadRef.current(); }, []);
  const [showArchived, setShowArchived] = useState(false);
  const active = useMemo(() => tasks.filter((t) => !t.archived_at), [tasks]);
  const archivedTasks = useMemo(() => tasks.filter((t) => t.archived_at), [tasks]);
  useEffect(() => setShowArchived(false), [projectId]);
  useAnnounce(active, preview);
  const awaiting = useMemo(() => active.filter((t) => t.status === 'awaiting').length, [active]);
  useEffect(() => { document.title = awaiting ? `(${awaiting}) boardvis` : 'boardvis'; }, [awaiting]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement as HTMLElement)?.tagName);
      if (e.key === 'n' && !typing && !dialog && project) { e.preventDefault(); setDialog({ kind: 'task' }); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [dialog, project]);

  const profileOptions = profiles.map((p) => ({ value: p.name, label: p.config_dir ? `${p.name}  (${p.config_dir.replace(/^.*\//, '~/')})` : `${p.name}  (padrão)` }));
  const close = () => setDialog(null);

  return (
    <>
      <a className="skip" href="#board">Ir para o quadro</a>
      <div className="app">
        <Sidebar projects={projects} current={projectId} awaiting={awaiting} online={online}
          onSelect={(id) => setProjectId(id)} onNew={() => setDialog({ kind: 'project' })} onProfiles={() => setDialog({ kind: 'profile' })} />
        <div className="main">
          <Topbar project={project} preview={preview} archived={archivedTasks.length} showArchived={showArchived} onToggleArchived={() => setShowArchived((v) => !v)} onChanged={refresh} onSettings={() => setDialog({ kind: 'settings' })} onNewTask={() => setDialog({ kind: 'task' })} />
          {showArchived
            ? <ArchivedList tasks={archivedTasks} onChanged={refresh} onBack={() => setShowArchived(false)} />
            : <Board project={project} tasks={active} loading={loading} testingId={preview?.taskId ?? null} onChanged={refresh} onNewProject={() => setDialog({ kind: 'project' })} />}
        </div>
      </div>

      {project && <Assistant project={project} onCreated={refresh} />}

      {dialog?.kind === 'project' && (
        <FormDialog title="Novo projeto" subtitle="Aponte a pasta de um repositório git que já existe na sua máquina." submitLabel="Criar projeto" onClose={close}
          fields={[
            { name: 'repo_path', label: 'Pasta do repositório', placeholder: '~/www/meu-projeto' },
            { name: 'name', label: 'Nome (opcional)' },
            { name: 'profile', label: 'Qual Claude Code usar?', options: profileOptions, value: profiles[0]?.name },
            { name: 'base_branch', label: 'Branch base', hint: 'Vazio = a branch atual do repositório.' },
          ]}
          onSubmit={async (v) => { const p = await api<Project>('POST', '/api/projects', v); await loadMeta(p.id); toast('Projeto criado.'); }} />
      )}
      {dialog?.kind === 'settings' && project && (
        <FormDialog title={`Ajustes de ${project.name}`} submitLabel="Salvar" onClose={close}
          fields={[
            { name: 'profile', label: 'Claude Code', options: profileOptions, value: project.profile, hint: 'Cada perfil é uma pasta de configuração do Claude Code (conta). Para usar outra, adicione um perfil.' },
            { name: 'default_exec_model', label: 'Agente que executa as tarefas', value: project.default_exec_model ?? '',
              options: [{ value: '', label: 'Automático: o Claude sugere um modelo por tarefa' }, ...taskModels.map((m) => ({ value: m, label: modelName(m) + (engineOf(m) === 'grok' ? ' (CLI do Grok)' : engineOf(m) === 'agy' ? ' (CLI do Antigravity)' : '') }))],
              hint: 'Vale para as tarefas novas deste projeto. Dá para trocar em cada tarefa (aba Detalhes). A revisão do código continua sendo do Claude.' },
            { name: 'reviewer_model', label: 'Modelo da revisão do código', options: models.map((m) => ({ value: m, label: modelName(m) })), value: project.reviewer_model, hint: 'Recomendado: Sonnet. É quem decide se o código volta para o agente.' },
            { name: 'review_model', label: 'Modelo dos textos (sugerir modelo, assistente e PR)', options: models.map((m) => ({ value: m, label: modelName(m) })), value: project.review_model },
            { name: 'max_cycles', label: 'Máximo de tentativas executar → revisar', value: String(project.max_cycles) },
            { name: 'base_branch', label: 'Branch base', value: project.base_branch },
            { name: 'preview_command', label: 'Comando para testar no celular (Metro)', value: project.preview_command ?? '', placeholder: 'pnpm mobile:start --port {port}', hint: 'Use {port} onde vai a porta. Deixe vazio se o projeto não é mobile.' },
            { name: 'preview_host', label: 'Endereço do computador para o celular', value: project.preview_host ?? '', placeholder: tailscale ?? '192.168.0.10', hint: tailscale ? `Tailscale detectado: ${tailscale}. O celular precisa estar no mesmo Tailscale.` : 'IP que o celular usa para alcançar este computador.' },
            { name: 'setup_command', label: 'Comando de preparação (se as dependências mudarem)', value: project.setup_command ?? '', placeholder: 'pnpm install --frozen-lockfile' },
            { name: 'allowed_tools', label: 'Comandos que o agente pode rodar', area: true, value: project.allowed_tools, hint: 'Separados por vírgula. “git push” e “git rebase” ficam de fora de propósito.' },
          ]}
          onSubmit={async (v) => { await api('PATCH', `/api/projects/${project.id}`, { ...v, max_cycles: Number(v.max_cycles) || 3 }); await loadMeta(project.id); toast('Ajustes salvos.'); }} />
      )}
      {dialog?.kind === 'task' && project && (
        <FormDialog title="Nova tarefa" subtitle="O modelo é sugerido automaticamente. No backlog o agente não executa nada: você move para “Para fazer” quando estiver pronta." submitLabel="Criar tarefa" images onClose={close}
          fields={[
            { name: 'title', label: 'Título', placeholder: 'Ex.: Adicionar filtro por data' },
            { name: 'description', label: 'Descrição', area: true, placeholder: 'O que mudar, onde, e como testar.' },
            { name: 'model', label: 'Agente', value: '', options: [{ value: '', label: project.default_exec_model ? `Padrão do projeto: ${modelName(project.default_exec_model)}` : 'Automático: o Claude sugere' }, ...taskModels.map((m) => ({ value: m, label: modelName(m) }))] },
            { name: 'dest', label: 'Onde colocar', value: 'backlog', options: [
              { value: 'backlog', label: 'Backlog — só guardar (o agente não executa)' },
              { value: 'todo', label: 'Para fazer — pronta para executar' },
              { value: 'run', label: 'Executar agora' },
            ] },
          ]}
          onSubmit={async (v, images) => {
            if (!v.title.trim()) throw new Error('Dê um título à tarefa.');
            const t = await api<Task>('POST', `/api/projects/${project.id}/tasks`, { ...v, images });
            if (v.dest === 'run') { location.href = `/tarefa/?id=${t.id}`; return; }   // acompanhar a execução
            await refresh();
            toast(v.dest === 'todo' ? 'Tarefa criada em “Para fazer”.' : 'Tarefa guardada no backlog.');
          }} />
      )}
      {dialog?.kind === 'profile' && (
        <FormDialog title="Perfis do Claude Code" submitLabel="Adicionar perfil" onClose={close}
          subtitle={`Detectados: ${profiles.map((p) => p.name).join(', ') || 'nenhum'}. Cada perfil é uma pasta de configuração (uma conta). Use isto só para uma pasta fora do padrão ~/.claude-*.`}
          fields={[
            { name: 'name', label: 'Nome do perfil', placeholder: 'claude-trabalho' },
            { name: 'config_dir', label: 'Pasta de configuração (CLAUDE_CONFIG_DIR)', placeholder: '~/.claude-trabalho', hint: 'Vazio = padrão do Claude Code (~/.claude).' },
          ]}
          onSubmit={async (v) => { await api('POST', '/api/profiles', v); await loadMeta(); toast('Perfil adicionado.'); }} />
      )}
      {dialog?.kind === 'confirm' && <ConfirmDialog {...dialog} onClose={close} />}
    </>
  );
}

export default function App() {
  return <ToastProvider><Shell /></ToastProvider>;
}
