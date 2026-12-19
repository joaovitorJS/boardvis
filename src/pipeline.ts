import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, all, get, logEvent, updateTask } from './db.ts';
import { MODELS, engineOf, runClaude, type RunResult } from './claude.ts';
import { UPLOAD_DIR, imageNote, markSent, taskImages, getUpload } from './uploads.ts';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await exec('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;

const ctx = (taskId: number) => {
  const task = get('SELECT * FROM tasks WHERE id = ?', taskId);
  const project = get('SELECT * FROM projects WHERE id = ?', task.project_id);
  const profile = get('SELECT * FROM profiles WHERE name = ?', project.profile);
  return { task, project, configDir: (profile?.config_dir ?? null) as string | null };
};

const addCost = (taskId: number, usd: number | null) => {
  if (usd) updateTask(taskId, { cost_usd: (get('SELECT cost_usd FROM tasks WHERE id = ?', taskId)?.cost_usd ?? 0) + usd });
};

const slug = (s: string) => s.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'task';

// ---------- Sugestão de modelo (Haiku) ----------
const SUGGEST_SCHEMA = {
  type: 'object',
  properties: {
    model: { type: 'string', enum: MODELS },
    reason: { type: 'string' },
  },
  required: ['model', 'reason'],
};

export async function suggestModel(taskId: number) {
  const { task, project, configDir } = ctx(taskId);
  const r = await runClaude({
    configDir, cwd: project.repo_path, model: project.review_model,
    permissionMode: 'default', disallowedTools: 'Bash,Edit,Write,NotebookEdit',
    schema: SUGGEST_SCHEMA,
    prompt: `Escolha o modelo mais adequado para executar esta tarefa de programação.
- claude-haiku-5-5: tarefas triviais e mecânicas (renomear, ajustar texto/estilo, pequenas correções isoladas).
- claude-sonnet-5-5: padrão para a maioria das funcionalidades e bugs de complexidade média.
- claude-opus-5-5: mudanças amplas ou arquiteturais, bugs sutis, refatorações grandes.
Responda com o modelo e uma justificativa de UMA frase em português.

Título: ${task.title}
Descrição: ${task.description || '(sem descrição)'}`,
  });
  addCost(taskId, r.costUsd);
  const s = r.structured;
  if (r.ok && s && MODELS.includes(s.model)) {
    updateTask(taskId, {
      suggested_model: s.model, suggestion_reason: s.reason ?? null,
      model: task.model ?? s.model,
    });
  }
}

// ---------- Execução + revisão ----------
const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    approved: { type: 'boolean' },
    summary: { type: 'string' },
    checks: { type: 'array', items: { type: 'string' } },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocker', 'minor'] },
          file: { type: 'string' },
          description: { type: 'string' },
        },
        required: ['severity', 'description'],
      },
    },
  },
  required: ['approved', 'summary', 'issues'],
};

const EXEC_SYSTEM = `Você está sendo orquestrado pelo boardvis. Trabalhe apenas dentro do diretório atual (um git worktree dedicado a esta tarefa). Não faça commit, push nem abra PR: o orquestrador cuida disso. Se for preciso atualizar a branch com a base do projeto, use “git fetch” e “git merge origin/<base>” (resolva conflitos e use “git add”); nunca use rebase, reset --hard nem push. Ao terminar, resuma em poucas linhas o que mudou.`;

async function ensureWorktree(taskId: number) {
  const { task, project } = ctx(taskId);
  if (task.worktree && existsSync(task.worktree)) return;
  const dir = join(DATA_DIR, 'worktrees', `p${project.id}`, `t${task.id}`);
  const branch = `boardvis/t${task.id}-${slug(task.title)}`;
  mkdirSync(join(DATA_DIR, 'worktrees', `p${project.id}`), { recursive: true });
  try {
    await git(project.repo_path, 'worktree', 'add', '-b', branch, dir, project.base_branch);
  } catch {
    await git(project.repo_path, 'worktree', 'add', dir, branch); // branch já existe
  }
  updateTask(taskId, { worktree: dir, branch });
}

/** Caminho de uma skill do projeto (ou do perfil do Claude) pelo nome, se existir. */
function findSkill(name: string, cwd: string, configDir: string | null): string | null {
  const home = process.env.HOME ?? '';
  for (const f of [join(cwd, '.claude', 'skills', name, 'SKILL.md'), join(configDir ?? join(home, '.claude'), 'skills', name, 'SKILL.md')])
    if (existsSync(f)) return f;
  return null;
}

const COMMIT_SCHEMA = {
  type: 'object',
  properties: { subject: { type: 'string' }, body: { type: 'string' } },
  required: ['subject', 'body'],
};

/** Commita o que o agente fez neste ciclo. A mensagem é escrita a partir do diff, seguindo as regras de commit do PROJETO. */
async function commitAll(taskId: number, cwd: string): Promise<void> {
  const { task, project, configDir } = ctx(taskId);
  await git(cwd, 'add', '-A');
  if (!(await git(cwd, 'status', '--porcelain')).trim()) return;
  const stat = await git(cwd, 'diff', '--cached', '--stat');
  const diff = (await git(cwd, 'diff', '--cached')).slice(0, 40000);
  const recent = (await git(cwd, 'log', '-8', '--format=%s').catch(() => '')).trim();
  const skill = findSkill('merge-request', cwd, configDir);

  const r = await runClaude({
    configDir, cwd, taskId, model: project.review_model,
    permissionMode: 'default', allowedTools: 'Read,Glob,Grep', disallowedTools: 'Bash,Edit,Write,NotebookEdit',
    schema: COMMIT_SCHEMA, timeoutMs: 90_000,
    prompt: `Escreva a mensagem de UM commit para as mudanças já preparadas (staged) abaixo.

Siga as regras de commit DESTE projeto. Leia-as antes de escrever:
${skill ? `- a seção "Commit" da skill em ${skill}\n` : ''}- as regras de commit do CLAUDE.md na raiz do projeto, se houver
Se o projeto não definir nada, use Conventional Commits em inglês. Nunca inclua "Co-Authored-By", "Generated with Claude Code" nem qualquer menção a ferramentas ou a IA.

Regras:
- "subject": a primeira linha, no formato que o projeto exige, curta, no imperativo.
- "body": pontos curtos (um por linha, começando com "- ") sobre o que ESTE diff muda; string vazia se for trivial.
- Descreva só o que este diff muda. Não use o título da tarefa se ele não descrever o diff (ele pode ser só o primeiro de vários ciclos de ajuste).

Tarefa (contexto): ${task.title}
Commits recentes do repositório (estilo de referência):
${recent || '(nenhum)'}

Resumo:\n${stat}\n\nDiff:\n${diff}`,
  });
  addCost(taskId, r.costUsd);
  const subject = r.ok ? String(r.structured?.subject ?? '').trim() : '';
  const body = r.ok ? String(r.structured?.body ?? '').trim() : '';
  if (!subject) logEvent(taskId, 'phase', 'Não consegui gerar a mensagem do commit; usei o título da tarefa.');
  await git(cwd, 'commit', '-m', subject ? (body ? `${subject}\n\n${body}` : subject) : task.title);
}

function formatIssues(rev: any): string {
  return (rev.issues ?? [])
    .map((i: any) => `- [${i.severity}] ${i.file ? i.file + ': ' : ''}${i.description}`)
    .join('\n');
}

const fail = (id: number, msg: string) => {
  logEvent(id, 'error', msg);
  updateTask(id, { status: 'failed', error: msg });
};

export async function processTask(taskId: number) {
  try {
    await ensureWorktree(taskId);
    for (;;) {
      let { task, project, configDir } = ctx(taskId);
      const cwd = task.worktree as string;
      const feedback: string | null = task.feedback;

      updateTask(taskId, { status: 'running', error: null, feedback: null });
      logEvent(taskId, 'phase', feedback ? 'Executando (ajustes)…' : 'Executando…');
      // Sessão retomada já viu as imagens antigas: manda só as novas. Sessão nova recebe todas.
      const model = task.model ?? MODELS[1];
      // A sessão pertence ao agente que a criou. Se o modelo da tarefa trocou de motor (Claude, Grok ou Antigravity), o novo agente não retoma: recomeça lendo a branch.
      const sameAgent = engineOf(task.session_model ?? model) === engineOf(model);
      const resuming = !!(feedback && task.session_id && sameAgent);
      const handoff = !!(feedback && task.session_id && !sameAgent);
      const imgs = taskImages(taskId).filter((i) => !resuming || !i.sent);
      const exec: RunResult = await runClaude({
        configDir, cwd, taskId, addDirs: imgs.length ? [UPLOAD_DIR] : undefined,
        onSession: (sid) => updateTask(taskId, { session_id: sid, session_model: model }),
        model,
        resume: resuming ? task.session_id : null,
        allowedTools: project.allowed_tools,
        appendSystemPrompt: EXEC_SYSTEM,
        prompt: resuming
          ? `Ajustes necessários na tarefa:\n${feedback}\n\nCorrija e confirme que testes/build passam.${imageNote(imgs)}`
          : `# ${task.title}\n\n${task.description}${handoff ? `\n\nOutro agente já trabalhou nesta tarefa: a branch atual tem os commits dele (veja "git log" e "git diff ${project.base_branch}...HEAD"). Continue a partir do que já existe, sem refazer do zero.` : ''}${feedback ? `\n\nObservações adicionais do usuário:\n${feedback}` : ''}\n\nImplemente a tarefa. Rode testes/lint/build do projeto se existirem.${imageNote(imgs)}`,
      });
      if (exec.ok) markSent(taskId, imgs.map((i) => i.id));
      addCost(taskId, exec.costUsd);
      if (exec.cancelled) { updateTask(taskId, { status: 'todo' }); logEvent(taskId, 'phase', 'Cancelada.'); return; }
      if (!exec.ok) return fail(taskId, `Execução falhou: ${exec.error}`);
      updateTask(taskId, { session_id: exec.sessionId ?? task.session_id, session_model: model });
      await commitAll(taskId, cwd);

      if (get('SELECT feedback FROM tasks WHERE id = ?', taskId)?.feedback) {
        logEvent(taskId, 'phase', 'Há um pedido novo na fila. Aplicando antes de revisar.');
        continue;
      }

      const ahead = (await git(cwd, 'rev-list', '--count', `${project.base_branch}..HEAD`)).trim();
      if (ahead === '0') return fail(taskId, 'O agente não fez nenhuma alteração.');

      updateTask(taskId, { status: 'reviewing' });
      logEvent(taskId, 'phase', `Revisando com ${project.reviewer_model}…`);
      const rev = await runClaude({
        configDir, cwd, taskId, model: project.reviewer_model,
        addDirs: taskImages(taskId).length ? [UPLOAD_DIR] : undefined,
        onSession: (sid) => updateTask(taskId, { review_session_id: sid }),
        allowedTools: project.allowed_tools,
        disallowedTools: 'Edit,Write,NotebookEdit',
        schema: REVIEW_SCHEMA,
        prompt: `Você é um revisor de código rigoroso. NÃO modifique arquivos.
Tarefa pedida:
# ${task.title}
${task.description}${imageNote(taskImages(taskId))}

1. Veja o que mudou: git diff ${project.base_branch}...HEAD
2. Verifique se a tarefa foi realmente cumprida e procure bugs, regressões e itens esquecidos.
3. Rode os testes/lint/build do projeto, se existirem, e liste em "checks" o que rodou e o resultado.
Marque approved=false se houver qualquer problema "blocker" (bug, teste quebrando, requisito não atendido). Problemas "minor" não reprovam.
Escreva o resumo em português.`,
      });
      addCost(taskId, rev.costUsd);
      const review = rev.structured;
      if (rev.cancelled) { updateTask(taskId, { status: 'todo' }); return; }
      if (!rev.ok || !review) return fail(taskId, `Revisão falhou: ${rev.error ?? 'resposta sem JSON'}`);

      const cycles = task.cycles + 1;
      const hasBlocker = (review.issues ?? []).some((i: any) => i.severity === 'blocker');
      const approved = review.approved && !hasBlocker;
      updateTask(taskId, { cycles, review_json: JSON.stringify({ ...review, approved }) });

      const queued: string | null = get('SELECT feedback FROM tasks WHERE id = ?', taskId)?.feedback ?? null;
      if (queued) {
        logEvent(taskId, 'phase', 'Há um pedido novo na fila. Aplicando.');
        if (!approved) updateTask(taskId, { feedback: `${queued}\n\nA revisão automática também encontrou:\n${formatIssues(review)}` });
        continue;
      }
      if (approved) {
        logEvent(taskId, 'phase', 'Revisão aprovada. Aguardando você.');
        updateTask(taskId, { status: 'awaiting' });
        // um pedido pode ter chegado neste exato instante
        if (get('SELECT feedback FROM tasks WHERE id = ?', taskId)?.feedback) updateTask(taskId, { status: 'ready', cycles: 0 });
        return;
      }
      if (cycles >= project.max_cycles) {
        return fail(taskId, `Revisão ainda reprova após ${cycles} ciclos:\n${formatIssues(review)}`);
      }
      logEvent(taskId, 'phase', `Revisão reprovou (ciclo ${cycles}/${project.max_cycles}). Voltando para execução.`);
      updateTask(taskId, { feedback: `A revisão automática encontrou problemas:\n${formatIssues(review)}` });
    }
  } catch (e: any) {
    fail(taskId, `Erro inesperado: ${e?.message ?? e}`);
  }
}

// ---------- PR ----------
const PR_SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string' }, body: { type: 'string' } },
  required: ['title', 'body'],
};

export async function openPr(taskId: number): Promise<string> {
  const { task, project, configDir } = ctx(taskId);
  const cwd = task.worktree as string;
  if (task.pr_url) {   // ajustes depois do PR aberto: só envia os commits novos para a mesma branch
    await git(cwd, 'push', 'origin', task.branch);
    updateTask(taskId, { status: 'pr_open' });
    logEvent(taskId, 'phase', `PR atualizado: ${task.pr_url}`);
    return task.pr_url;
  }
  const skill = findSkill('merge-request', cwd, configDir);
  if (skill) return openPrWithSkill(taskId, skill);

  const diff = (await git(cwd, 'diff', `${project.base_branch}...HEAD`)).slice(0, 60000);
  const stat = await git(cwd, 'diff', '--stat', `${project.base_branch}...HEAD`);
  const r = await runClaude({
    configDir, cwd, taskId, model: project.review_model,
    permissionMode: 'default', disallowedTools: 'Bash,Edit,Write,NotebookEdit',
    schema: PR_SCHEMA,
    prompt: `Escreva o título (curto, imperativo) e a descrição em Markdown de um Pull Request, em português.
Inclua: o que mudou, por quê e como testar.
Tarefa: ${task.title}\n${task.description}\n\nResumo:\n${stat}\n\nDiff:\n${diff}`,
  });
  addCost(taskId, r.costUsd);
  const pr = r.structured;
  const title = r.ok && pr?.title ? pr.title : task.title;
  const body = r.ok && pr?.body ? pr.body : task.description;

  await git(cwd, 'push', '-u', 'origin', task.branch);
  const out = await exec('gh', ['pr', 'create', '--base', project.base_branch, '--head', task.branch, '--title', title, '--body', body], { cwd });
  const url = out.stdout.trim().split('\n').pop()!;
  updateTask(taskId, { status: 'pr_open', pr_url: url });
  logEvent(taskId, 'phase', `PR aberto: ${url}`);
  return url;
}

export const taskDiff = async (taskId: number) => {
  const { task, project } = ctx(taskId);
  if (!task.worktree || !existsSync(task.worktree)) return '';
  return git(task.worktree, 'diff', `${project.base_branch}...HEAD`);
};

export async function removeWorktree(taskId: number) {
  const { task, project } = ctx(taskId);
  if (task.worktree && existsSync(task.worktree)) {
    await git(project.repo_path, 'worktree', 'remove', '--force', task.worktree).catch(() => {});
  }
}

// ---------- Fila ----------
const MAX_PARALLEL = Number(process.env.BOARDVIS_PARALLEL ?? 2);
const active = new Set<number>();

export function startQueue() {
  // O que estava em andamento quando o servidor caiu não tem como continuar.
  for (const t of all("SELECT id FROM tasks WHERE status IN ('running','reviewing')")) {
    updateTask(t.id, { status: 'failed', error: 'Interrompida: o servidor foi reiniciado. Tente de novo.' });
  }
  setInterval(() => {
    if (active.size >= MAX_PARALLEL) return;
    const next = all("SELECT id FROM tasks WHERE status = 'ready' ORDER BY id LIMIT ?", MAX_PARALLEL - active.size);
    for (const t of next) {
      if (active.has(t.id)) continue;
      active.add(t.id);
      updateTask(t.id, { status: 'running' });
      processTask(t.id).finally(() => active.delete(t.id));
    }
  }, 1500);
}

// ---------- Assistente de criação de tarefas (Haiku) ----------
const ASSIST_SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    refs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          taskId: { type: 'integer' },
          verdict: { type: 'string', enum: ['pronta', 'bloqueada', 'info'] },
          note: { type: 'string' },
        },
        required: ['taskId', 'verdict', 'note'],
      },
    },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['move', 'run'] },
          taskId: { type: 'integer' },
          to: { type: 'string', enum: ['backlog', 'todo'] },
          reason: { type: 'string' },
        },
        required: ['type', 'taskId', 'reason'],
      },
    },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          model: { type: 'string', enum: MODELS },
          reason: { type: 'string' },
          destination: { type: 'string', enum: ['backlog', 'todo', 'run'] },
        },
        required: ['title', 'description', 'model', 'reason', 'destination'],
      },
    },
  },
  required: ['reply', 'tasks', 'refs', 'actions'],
};

export async function assistantChat(projectId: number, messages: { role: string; text: string; images?: string[] }[]) {
  const project = get('SELECT * FROM projects WHERE id = ?', projectId);
  if (!project) throw new Error('Projeto não encontrado.');
  const profile = get('SELECT * FROM profiles WHERE name = ?', project.profile);
  const STATUS_LABEL: Record<string, string> = {
    backlog: 'Backlog (guardada; o agente NÃO executa)', todo: 'Para fazer (pronta para executar)', ready: 'Na fila',
    running: 'Executando', reviewing: 'Revisando', awaiting: 'Aguardando o usuário revisar', pr_open: 'PR aberto', failed: 'Falhou',
  };
  const rows = all('SELECT id, status, title, description, model, suggested_model, review_json, error, pr_url FROM tasks WHERE project_id = ? AND archived_at IS NULL ORDER BY id', projectId);
  const board = rows.length ? rows.map((t: any) => {
    let extra = '';
    if (t.status === 'awaiting' && t.review_json) { try { extra = `\n   revisão: ${String(JSON.parse(t.review_json).summary).slice(0, 200)}`; } catch { /* ignora */ } }
    if (t.status === 'failed' && t.error) extra = `\n   erro: ${String(t.error).split('\n')[0].slice(0, 150)}`;
    if (t.status === 'pr_open' && t.pr_url) extra = `\n   PR: ${t.pr_url}`;
    return `#${t.id} [${STATUS_LABEL[t.status] ?? t.status}] ${t.title}\n   ${String(t.description || '(sem descrição)').replace(/\s+/g, ' ').slice(0, 500)}${extra}`;
  }).join('\n') : '(o quadro está vazio)';

  const history = messages.slice(-12)
    .map((m) => {
      // Imagens da mensagem do usuário: o assistente tem Read e abre cada uma pelo caminho.
      const files = (m.role === 'user' && Array.isArray(m.images) ? m.images : []).slice(0, 6).map((id) => getUpload(String(id))).filter(Boolean);
      const att = files.length ? `\n   [imagens anexadas, abra com Read: ${files.map((f) => `${f!.path} (${f!.name})`).join('; ')}]` : '';
      return `${m.role === 'user' ? 'Usuário' : 'Assistente'}: ${String(m.text).slice(0, 4000)}${att}`;
    })
    .join('\n');

  const r = await runClaude({
    configDir: profile?.config_dir ?? null,
    cwd: project.repo_path,
    model: project.review_model,
    permissionMode: 'default',
    addDirs: [UPLOAD_DIR],
    allowedTools: 'Read,Glob,Grep',          // somente leitura: ele entende o código, mas não altera nada
    disallowedTools: 'Bash,Edit,Write,NotebookEdit',
    schema: ASSIST_SCHEMA,
    timeoutMs: 120_000,
    prompt: `Você é o assistente do boardvis, um quadro de tarefas em que um agente de programação executa cada tarefa num git worktree do repositório atual.
Você ajuda o usuário a (1) criar tarefas e (2) entender e organizar o QUADRO.

QUADRO ATUAL DO PROJETO "${project.name}" (dados reais, atualizados agora):
${board}

Como interpretar o pedido:
- Perguntas sobre "tarefas", "o que dá para fazer", "o que está pendente/em revisão/travado/pronto", "o que falta" etc. referem-se SEMPRE ao quadro acima, nunca ao código em geral. Responda a partir dele.
- "Dá para fazer" = tarefa em Backlog ou Para fazer cujo pré-requisito JÁ existe. Descrições costumam dizer "depois da tarefa X", "só quando o módulo Y existir", "quando Z existir". Confira no repositório (Glob/Grep/Read) se o que a tarefa pressupõe existe de fato, e veja se depende de outra tarefa do quadro que ainda não foi concluída (concluída = PR aberto). Seja honesto: se não conseguiu confirmar, diga.
- Cite tarefas em "refs" (uma por tarefa relevante): verdict "pronta" (dá para fazer agora), "bloqueada" (note diz o que falta, ex.: "depende da #10") ou "info". No "reply" resuma em poucas frases; os detalhes por tarefa vão em "refs".
- Se tarefas diferentes mexem nos mesmos arquivos, avise em "reply" que é melhor executar uma de cada vez.
- "actions": proponha SOMENTE quando o usuário pedir para mover ou executar (ex.: "move as prontas para Para fazer", "executa a 6"). Tipos: {"type":"move","taskId":N,"to":"todo"|"backlog"} e {"type":"run","taskId":N}. Para executar uma tarefa do Backlog, proponha primeiro o move para "todo" e depois o run. O usuário confirma cada ação; nada é feito sem isso.
- Se o pedido for criar tarefas novas, use "tasks" (regras abaixo). Se for só consulta, "tasks" vazio.

Regras gerais:
- Responda em português do Brasil, tom simples e direto, SEM markdown (a resposta pode ser lida em voz alta). Consultas ao quadro: até 5 frases curtas; criação de tarefas: 1 a 3 frases.
- A entrada pode vir de ditado por voz e ter erros de transcrição: interprete a intenção.
- Pode ler arquivos do repositório (Read, Glob, Grep). Não altere nada.

Criação de tarefas (campo "tasks"):
- Se o pedido for claro, devolva as tarefas. Se for grande, quebre em tarefas pequenas e independentes (cada uma entregável num PR).
- Prefira agir: se der para seguir com uma suposição razoável e simples, siga e registre a suposição na descrição ("Suposição: ..."). Só pergunte (UMA pergunta curta em "reply", "tasks" vazio) quando for impossível escrever uma tarefa útil sem a resposta. Depois que o usuário respondeu uma pergunta, não pergunte de novo.
- Destino ("destination"): SEMPRE "backlog" por padrão. "todo" só se o usuário disser que está pronta ou é prioridade. "run" SOMENTE se pedir explicitamente para executar já. Na dúvida, "backlog". Diga na resposta onde as tarefas vão ficar.
- Cada tarefa: "title" curto no imperativo; "description" com o que mudar, onde (arquivos/pastas quando souber) e o critério de pronto; "model" = claude-haiku-5-5 (trivial/mecânico), claude-sonnet-5-5 (padrão) ou claude-opus-5-5 (amplo, arquitetural ou sutil); "reason" = uma frase sobre a escolha do modelo.

Conversa até agora:
${history}

Responda à última mensagem do usuário.`,
  });
  if (!r.ok || !r.structured) throw new Error(r.error ?? 'O assistente não respondeu.');
  const out = r.structured;
  const byId = new Map(rows.map((t: any) => [t.id, t]));
  const refs = (Array.isArray(out.refs) ? out.refs : [])
    .filter((x: any) => byId.has(x?.taskId))
    .map((x: any) => ({ taskId: x.taskId, title: byId.get(x.taskId).title, status: byId.get(x.taskId).status,
      verdict: ['pronta', 'bloqueada', 'info'].includes(x.verdict) ? x.verdict : 'info', note: String(x.note ?? '') }));
  // Só propõe o que é permitido pelo estado atual; "run" de uma tarefa do backlog só vale se um "move" para todo vier antes.
  const sim = new Map(rows.map((t: any) => [t.id, t.status]));
  const actions: any[] = [];
  for (const a of Array.isArray(out.actions) ? out.actions : []) {
    const st = sim.get(a?.taskId);
    if (!st) continue;
    if (a.type === 'move' && ['backlog', 'todo', 'failed'].includes(st) && ['backlog', 'todo'].includes(a.to)) {
      if (st === a.to) continue;
      sim.set(a.taskId, a.to); actions.push({ type: 'move', taskId: a.taskId, to: a.to, title: byId.get(a.taskId).title, reason: String(a.reason ?? '') });
    } else if (a.type === 'run' && ['todo', 'failed'].includes(st)) {
      sim.set(a.taskId, 'ready'); actions.push({ type: 'run', taskId: a.taskId, title: byId.get(a.taskId).title, reason: String(a.reason ?? '') });
    }
  }
  return {
    refs, actions,
    reply: String(out.reply ?? ''),
    tasks: (Array.isArray(out.tasks) ? out.tasks : [])
      .filter((t: any) => t?.title && MODELS.includes(t.model))
      .map((t: any) => ({ title: String(t.title), description: String(t.description ?? ''), model: t.model, reason: String(t.reason ?? ''),
        destination: ['backlog', 'todo', 'run'].includes(t.destination) ? t.destination : 'backlog' })),
  };
}


const MR_SCHEMA = {
  type: 'object',
  properties: {
    opened: { type: 'boolean' },
    pr_url: { type: 'string' },
    title: { type: 'string' },
    problem: { type: 'string' },
  },
  required: ['opened', 'pr_url', 'title', 'problem'],
};

/** Abre o PR pela skill "merge-request" do próprio projeto: ela define commit, título e corpo do PR. */
async function openPrWithSkill(taskId: number, skill: string): Promise<string> {
  const { task, project, configDir } = ctx(taskId);
  const cwd = task.worktree as string;
  logEvent(taskId, 'phase', 'Abrindo o PR com a skill merge-request do projeto…');
  const r = await runClaude({
    configDir, cwd, taskId, model: project.review_model,
    permissionMode: 'acceptEdits',
    allowedTools: ['Skill', 'Read', 'Glob', 'Grep', 'Write',
      'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git branch:*)', 'Bash(git add:*)',
      'Bash(git commit:*)', 'Bash(git reset:*)', 'Bash(git push:*)', 'Bash(git rev-parse:*)', 'Bash(git remote:*)',
      'Bash(gh pr create:*)', 'Bash(gh pr view:*)', 'Bash(gh label list:*)', 'Bash(gh auth status:*)', 'Bash(gh repo view:*)',
      'Bash(pnpm:*)', 'Bash(npm:*)', 'Bash(node -v:*)', 'Bash(ls:*)', 'Bash(cat:*)'].join(','),
    disallowedTools: 'Edit,NotebookEdit',
    schema: MR_SCHEMA, timeoutMs: 20 * 60_000,
    prompt: `O usuário revisou e APROVOU esta tarefa. Abra o pull request usando a skill "merge-request" do projeto (${skill}). Siga a skill à risca: commit, título do PR e corpo.

Contexto:
- Tarefa: ${task.title}\n${task.description}
- Branch da tarefa (já existe, é a atual; use-a e NÃO a renomeie nem troque de branch): ${task.branch}
- Destino do PR: ${project.base_branch}
- A branch ainda não foi publicada. Os commits locais podem ter mensagens fora do padrão do projeto: se for o caso, reorganize/reescreva os commits LOCAIS para seguirem a skill, sem mudar o conteúdo final dos arquivos.
- O worktree já tem as dependências instaladas. Rode as verificações que a skill pede e use o resultado REAL. Se algo falhar, NÃO abra o PR: devolva opened=false e explique em "problem".
- Escreva o corpo do PR num arquivo FORA do repositório (por exemplo /tmp/boardvis-pr-${taskId}.md) e passe com --body-file.
- O corpo do PR e as mensagens de commit NÃO podem ter nenhuma assinatura de ferramenta ou de IA: nada de "Generated with Claude Code", robô, "Co-Authored-By" nem links para claude.com. Só o conteúdo que a skill pede.
- Depois de abrir o PR, devolva opened=true, a URL em "pr_url" e o título usado em "title" ("problem" vazio).`,
  });
  addCost(taskId, r.costUsd);
  if (r.error && !r.structured) throw new Error(r.error);
  let url = r.structured?.opened ? String(r.structured.pr_url ?? '').trim() : '';
  if (!url) {   // o PR pode ter sido aberto mesmo sem a resposta estruturada
    url = (await exec('gh', ['pr', 'view', task.branch, '--json', 'url', '-q', '.url'], { cwd }).then((o) => o.stdout.trim()).catch(() => ''));
  }
  if (!url) throw new Error(`A skill não abriu o PR. ${r.structured?.problem || r.error || 'Veja a sessão do Claude desta tarefa.'}`);
  updateTask(taskId, { status: 'pr_open', pr_url: url });
  logEvent(taskId, 'phase', `PR aberto: ${r.structured?.title ? r.structured.title + ' — ' : ''}${url}`);
  return url;
}
