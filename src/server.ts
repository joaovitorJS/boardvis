import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { join, resolve, basename, relative } from 'node:path';
import { DEFAULT_ALLOWED_TOOLS, all, get, logEvent, run, updateTask } from './db.ts';
import { cancelTask, MODELS, TASK_MODELS } from './claude.ts';
import { MAX_IMAGE_BYTES, cleanupUploads, getUpload, linkImages, saveUpload, taskImages, unlinkImage, validIds } from './uploads.ts';
import { DEFAULT_TTS_VOICE, TTS_VOICES, synth, ttsAvailable } from './tts.ts';
import { getPreview, previewTaskId, startPreview, stopPreview } from './preview.ts';
import { assistantChat, openPr, removeWorktree, startQueue, suggestModel, taskDiff } from './pipeline.ts';

const exec = promisify(execFile);
const app = new Hono();

const parseTask = (t: any) => (t ? { ...t, review: t.review_json ? JSON.parse(t.review_json) : null, images: taskImages(t.id).map(({ id, name }) => ({ id, name })) } : t);
const bad = (c: any, msg: string, status = 400) => c.json({ error: msg }, status);


// ---- detecção para projetos mobile (Expo/React Native) ----
function tailscaleIp(): string | null {
  for (const [name, addrs] of Object.entries(networkInterfaces()))
    if (/^tailscale/i.test(name)) { const a = addrs?.find((x) => x.family === 'IPv4'); if (a) return a.address; }
  return null;
}
function detectMobile(repo: string) {
  let previewCmd: string | null = null;
  try {
    const pkg = JSON.parse(readFileSync(resolve(repo, 'package.json'), 'utf8'));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (pkg.scripts?.['mobile:start']) previewCmd = 'pnpm mobile:start --port {port}';
    else if (deps.expo) previewCmd = 'npx expo start --port {port}';
  } catch { /* sem package.json na raiz */ }
  const setup = existsSync(resolve(repo, 'pnpm-lock.yaml')) ? 'pnpm install --frozen-lockfile'
    : existsSync(resolve(repo, 'yarn.lock')) ? 'yarn install --frozen-lockfile'
    : existsSync(resolve(repo, 'package-lock.json')) ? 'npm ci' : null;
  return { previewCmd, setup, host: previewCmd ? tailscaleIp() : null };
}
// Projetos cadastrados antes da detecção mobile ficam sem comando de teste: preenche só o que está vazio (nunca sobrescreve).
function fillPreviewDefaults(id: number) {
  const p = get('SELECT * FROM projects WHERE id = ?', id);
  if (!p) return null;
  const m = detectMobile(p.repo_path);
  if (!m.previewCmd) return null;
  if (!p.preview_command) run('UPDATE projects SET preview_command = ? WHERE id = ?', m.previewCmd, id);
  if (!p.preview_host) run('UPDATE projects SET preview_host = ? WHERE id = ?', m.host, id);
  if (!p.setup_command && m.setup) run('UPDATE projects SET setup_command = ? WHERE id = ?', m.setup, id);
  return get('SELECT * FROM projects WHERE id = ?', id);
}
for (const p of all('SELECT id FROM projects WHERE preview_command IS NULL')) fillPreviewDefaults(p.id);
app.post('/api/projects/:id/detect-preview', (c) => {
  const p = fillPreviewDefaults(Number(c.req.param('id')));
  return p ? c.json(p) : bad(c, 'Não encontrei um projeto Expo/mobile nesta pasta. Informe o comando em Ajustes.');
});
app.get('/api/network', (c) => c.json({ tailscale: tailscaleIp() }));

// ---- voz neural do servidor ----
app.get('/api/tts/status', (c) => c.json({ available: ttsAvailable(), default: DEFAULT_TTS_VOICE, voices: TTS_VOICES }));
app.post('/api/tts', async (c) => {
  const b = await c.req.json().catch(() => ({}));
  try {
    const mp3 = await synth(String(b.text ?? ''), String(b.voice || DEFAULT_TTS_VOICE));
    return c.body(new Uint8Array(mp3), 200, { 'content-type': 'audio/mpeg', 'cache-control': 'private, max-age=86400' });
  } catch (e: any) { return bad(c, e.message, 502); }
});

// ---- imagens anexadas (prints) ----
// Corpo cru da imagem; o nome vem em x-filename (URL-encoded). O tipo é conferido pelos bytes, não pelo que o navegador diz.
app.post('/api/uploads', async (c) => {
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > MAX_IMAGE_BYTES + 1024) return bad(c, 'Imagem grande demais (máximo 15 MB).', 413);
  let name = 'imagem'; try { name = decodeURIComponent(c.req.header('x-filename') ?? '') || name; } catch { /* nome inválido */ }
  try { return c.json(saveUpload(Buffer.from(await c.req.arrayBuffer()), name)); }
  catch (e: any) { return bad(c, e.message, 415); }
});
app.get('/api/uploads/:id', (c) => {
  const u = getUpload(c.req.param('id'));
  if (!u) return bad(c, 'Imagem não encontrada.', 404);
  return c.body(new Uint8Array(readFileSync(u.path)), 200, { 'content-type': u.mime, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' });
});

// ---- perfis ----
// Uso do plano (janela de 5 h e semana): lido do cache que o próprio Claude Code mantém em <perfil>/.claude.json. Não lê credenciais nem usa rede.
const usageOf = (p: any) => {
  const file = p.config_dir ? join(p.config_dir, '.claude.json') : join(homedir(), '.claude.json');
  let u: any = null;
  try { u = JSON.parse(readFileSync(file, 'utf8')).cachedUsageUtilization ?? null; } catch { /* sem arquivo */ }
  if (!u?.utilization) return { profile: p.name, available: false };
  const now = Date.now();
  const win = (w: any) => w && typeof w.utilization === 'number'
    ? { percent: Math.round(w.utilization), resets_at: w.resets_at ?? null, expired: !!w.resets_at && Date.parse(w.resets_at) <= now } : null;
  const x = u.utilization;
  return {
    profile: p.name, available: true, fetched_at: u.fetchedAtMs ? new Date(u.fetchedAtMs).toISOString() : null,
    five_hour: win(x.five_hour), seven_day: win(x.seven_day),
    models: [['Opus', x.seven_day_opus], ['Sonnet', x.seven_day_sonnet]].map(([name, w]) => ({ name, ...win(w) })).filter((m: any) => m.percent !== undefined),
  };
};
app.get('/api/usage/:profile', (c) => {
  const p = get('SELECT * FROM profiles WHERE name = ?', c.req.param('profile'));
  return p ? c.json(usageOf(p)) : bad(c, 'Perfil não encontrado.', 404);
});
// Atualiza o cache rodando `claude -p /usage` com o perfil: comando local do Claude Code, não chama o modelo (nem gasta o plano) e leva ~3 s.
// Roda fora de qualquer projeto para não carregar CLAUDE.md. Não lemos credenciais: quem consulta a conta é o próprio Claude Code.
app.post('/api/usage/:profile/refresh', async (c) => {
  const p = get('SELECT * FROM profiles WHERE name = ?', c.req.param('profile'));
  if (!p) return bad(c, 'Perfil não encontrado.', 404);
  const env = { ...process.env } as NodeJS.ProcessEnv;
  if (p.config_dir) env.CLAUDE_CONFIG_DIR = p.config_dir; else delete env.CLAUDE_CONFIG_DIR;
  const before = (usageOf(p) as any).fetched_at ?? null;
  try { await exec('claude', ['-p', '/usage'], { cwd: homedir(), env, timeout: 40_000 }); }
  catch (e: any) { return bad(c, e.killed ? 'O Claude Code demorou demais para responder.' : `Não consegui atualizar: ${String(e.stderr || e.message).trim().slice(0, 200)}`, 502); }
  const u = usageOf(p) as any;
  // O Claude Code limita consultas seguidas: se o dado não mudou, devolve o que há e avisa, sem tratar como erro.
  return c.json({ ...u, refreshed: !u.available || u.fetched_at !== before });
});

app.get('/api/profiles', (c) => c.json(all('SELECT * FROM profiles ORDER BY name')));
app.post('/api/profiles', async (c) => {
  const b = await c.req.json();
  if (!b.name?.trim()) return bad(c, 'nome obrigatório');
  const dir = b.config_dir?.trim().replace(/^~/, process.env.HOME ?? '~');
  if (dir && !existsSync(dir)) return bad(c, 'Essa pasta de configuração não existe.');
  b.config_dir = dir;
  run('INSERT OR REPLACE INTO profiles (name, config_dir) VALUES (?, ?)', b.name.trim(), b.config_dir?.trim() || null);
  return c.json({ ok: true });
});
app.get('/api/models', (c) => c.json(MODELS));
// Modelos que uma tarefa pode usar para executar: os do Claude e os do Grok.
app.get('/api/task-models', (c) => c.json(TASK_MODELS));

// ---- projetos ----
app.get('/api/projects', (c) => c.json(all('SELECT * FROM projects ORDER BY name')));
app.post('/api/projects', async (c) => {
  const b = await c.req.json();
  const repo = resolve(String(b.repo_path ?? '').replace(/^~/, process.env.HOME ?? '~'));
  if (!existsSync(repo)) return bad(c, 'Pasta não encontrada.');
  let branch: string;
  try {
    await exec('git', ['rev-parse', '--git-dir'], { cwd: repo });
    branch = b.base_branch?.trim() ||
      (await exec('git', ['branch', '--show-current'], { cwd: repo })).stdout.trim() || 'main';
  } catch { return bad(c, 'Essa pasta não é um repositório git.'); }
  if (!get('SELECT 1 AS x FROM profiles WHERE name = ?', b.profile)) return bad(c, 'Perfil inexistente.');
  const mobile = detectMobile(repo);
  const r = run(
    'INSERT INTO projects (name, repo_path, base_branch, profile, review_model, allowed_tools, max_cycles, setup_command, preview_command, preview_host) VALUES (?,?,?,?,?,?,?,?,?,?)',
    b.name?.trim() || basename(repo), repo, branch, b.profile, b.review_model || 'claude-haiku-5-5',
    b.allowed_tools || DEFAULT_ALLOWED_TOOLS, Number(b.max_cycles) || 3, mobile.setup, mobile.previewCmd, mobile.host,
  );
  return c.json(get('SELECT * FROM projects WHERE id = ?', r.lastInsertRowid));
});
app.patch('/api/projects/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const b = await c.req.json();
  if (b.default_exec_model && !TASK_MODELS.includes(b.default_exec_model)) return bad(c, 'Modelo desconhecido.');
  if (b.default_exec_model === '') b.default_exec_model = null;
  for (const k of ['name', 'base_branch', 'profile', 'review_model', 'reviewer_model', 'default_exec_model', 'allowed_tools', 'max_cycles', 'setup_command', 'preview_command', 'preview_host']) {
    if (b[k] !== undefined) run(`UPDATE projects SET ${k} = ? WHERE id = ?`, b[k], id);
  }
  return c.json(get('SELECT * FROM projects WHERE id = ?', id));
});

// ---- tarefas ----
app.get('/api/projects/:id/tasks', (c) =>
  c.json(all('SELECT * FROM tasks WHERE project_id = ? ORDER BY id', Number(c.req.param('id'))).map(parseTask)));

app.post('/api/projects/:id/tasks', async (c) => {
  const b = await c.req.json();
  if (!b.title?.trim()) return bad(c, 'título obrigatório');
  // Se o assistente já escolheu o modelo, não gasta outra chamada para sugerir.
  const preset = MODELS.includes(b.suggested_model) ? b.suggested_model : null;
  // Agente padrão do projeto (ex.: Grok): vale quando ninguém escolheu outro. Um modelo igual ao sugerido (rascunho do assistente) não conta como escolha.
  const pj = get('SELECT default_exec_model FROM projects WHERE id = ?', Number(c.req.param('id')));
  if (!pj) return bad(c, 'Projeto não encontrado.', 404);
  if (b.model && !TASK_MODELS.includes(b.model)) return bad(c, 'Modelo desconhecido.');
  const explicit = b.model && b.model !== b.suggested_model;
  const model = explicit ? b.model : (pj.default_exec_model || b.model || preset);
  const r = run('INSERT INTO tasks (project_id, title, description, model, suggested_model, suggestion_reason) VALUES (?,?,?,?,?,?)',
    Number(c.req.param('id')), b.title.trim(), b.description ?? '', model, preset, preset ? String(b.suggestion_reason ?? '') : null);
  const id = Number(r.lastInsertRowid);
  linkImages(id, validIds(b.images));
  // Destino: backlog (padrão, o agente NÃO executa), todo (pronta para executar) ou run (executar agora).
  const dest = ['backlog', 'todo', 'run'].includes(b.dest) ? b.dest : 'backlog';
  if (!preset && !model) {   // modelo já definido (escolhido ou padrão do projeto): não gasta chamada para sugerir
    const sug = suggestModel(id).catch((e) => logEvent(id, 'error', `Sugestão de modelo falhou: ${e.message}`));
    if (dest === 'run') await sug;   // precisa do modelo antes de entrar na fila
  }
  if (dest === 'todo') updateTask(id, { status: 'todo' });
  if (dest === 'run') {
    const cur = get('SELECT model, suggested_model FROM tasks WHERE id = ?', id);
    updateTask(id, { status: 'ready', model: cur.model ?? cur.suggested_model ?? MODELS[1] });
    logEvent(id, 'phase', 'Na fila.');
  }
  return c.json(parseTask(get('SELECT * FROM tasks WHERE id = ?', id)));
});

// ---- assistente (Haiku) ----
app.post('/api/assistant', async (c) => {
  const b = await c.req.json();
  if (!Array.isArray(b.messages) || !b.messages.length) return bad(c, 'mensagem vazia');
  try { return c.json(await assistantChat(Number(b.project_id), b.messages)); }
  catch (e: any) { return bad(c, e.message, 500); }
});

app.get('/api/tasks/:id', (c) => c.json(parseTask(get('SELECT * FROM tasks WHERE id = ?', Number(c.req.param('id'))))));

app.patch('/api/tasks/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const b = await c.req.json();
  const f: Record<string, any> = {};
  for (const k of ['title', 'description', 'model']) if (b[k] !== undefined) f[k] = b[k] || null;
  if (f.title === null) delete f.title;
  if (f.model && !TASK_MODELS.includes(f.model)) return bad(c, 'Modelo desconhecido.');
  updateTask(id, f);
  if (b.resuggest) suggestModel(id).catch(() => {});
  return c.json(parseTask(get('SELECT * FROM tasks WHERE id = ?', id)));
});

app.delete('/api/tasks/:id', async (c) => {
  const id = Number(c.req.param('id'));
  await stopPreview(id).catch(() => {});
  cancelTask(id);
  await removeWorktree(id);
  run('DELETE FROM tasks WHERE id = ?', id);
  return c.json({ ok: true });
});

const withTask = (statuses: string[], fn: (t: any, id: number, c: any) => Promise<any> | any, opts: { archived?: boolean } = {}) => async (c: any) => {
  const id = Number(c.req.param('id'));
  const t = get('SELECT * FROM tasks WHERE id = ?', id);
  if (!t) return bad(c, 'tarefa não encontrada', 404);
  if (t.archived_at && !opts.archived) return bad(c, 'Esta tarefa está arquivada. Desarquive para continuar.', 409);
  if (!statuses.includes(t.status)) return bad(c, `Ação inválida no estado "${t.status}".`, 409);
  return fn(t, id, c);
};

// Backlog/Falhou -> Pronta (a fila pega e executa)
app.post('/api/tasks/:id/run', withTask(['backlog', 'todo', 'failed'], (t, id) => {
  if (t.status === 'backlog') return Response.json({ error: 'Tarefas no backlog não são executadas. Mova para “Para fazer” primeiro.' }, { status: 409 });
  updateTask(id, { status: 'ready', error: null, cycles: 0, model: t.model ?? t.suggested_model ?? MODELS[1] });
  logEvent(id, 'phase', 'Na fila.');
  return Response.json({ ok: true });
}));

// Mover entre Backlog e Para fazer (só o que está em "Para fazer" pode ser executado)
app.post('/api/tasks/:id/move', withTask(['backlog', 'todo', 'failed'], async (t, id, c) => {
  const b = await c.req.json();
  if (!['backlog', 'todo'].includes(b.to)) return bad(c, 'destino inválido');
  updateTask(id, { status: b.to, error: null });
  return c.json({ ok: true });
}));

// Arquivar tira a tarefa do quadro sem apagar nada (branch, worktree, histórico e PR continuam). Só tarefas paradas.
app.post('/api/tasks/:id/archive', withTask(['backlog', 'todo', 'awaiting', 'pr_open', 'failed'], async (t, id, c) => {
  await stopPreview(id).catch(() => {});
  run("UPDATE tasks SET archived_at = datetime('now') WHERE id = ?", id);
  return c.json({ ok: true });
}));
app.post('/api/tasks/:id/unarchive', withTask(['backlog', 'todo', 'awaiting', 'pr_open', 'failed'], (t, id, c) => {
  run('UPDATE tasks SET archived_at = NULL WHERE id = ?', id);
  return c.json({ ok: true });
}, { archived: true }));
app.post('/api/tasks/:id/cancel', withTask(['ready', 'running', 'reviewing'], (t, id) => {
  if (t.status === 'ready' || !cancelTask(id)) updateTask(id, { status: 'todo' });
  return Response.json({ ok: true });
}));

// Pedir ajustes a qualquer momento: se o agente está trabalhando, o pedido entra na fila e é aplicado em seguida.
app.post('/api/tasks/:id/feedback', withTask(['ready', 'running', 'reviewing', 'awaiting', 'failed', 'pr_open'], async (t, id, c) => {
  const b = await c.req.json();
  const imgs = validIds(b.images);
  if (!b.text?.trim() && !imgs.length) return bad(c, 'descreva o ajuste');
  const text = String(b.text ?? '').trim() || '(sem texto: veja as imagens anexadas)';
  const idle = ['awaiting', 'failed', 'pr_open'].includes(t.status);
  if (idle && !t.session_id) return bad(c, 'tarefa sem sessão para continuar; use "Executar" de novo.');
  linkImages(id, imgs);
  logEvent(id, 'user', text, imgs);
  const entry = `Pedido de ajuste do usuário:\n${text}`;
  const cur = get('SELECT feedback FROM tasks WHERE id = ?', id)?.feedback;
  updateTask(id, { feedback: cur ? `${cur}\n\n${entry}` : entry });
  // Se a tarefa acabou de ficar ociosa enquanto isso, recoloca na fila.
  if (['awaiting', 'failed', 'pr_open'].includes(get('SELECT status FROM tasks WHERE id = ?', id).status))
    updateTask(id, { status: 'ready', cycles: 0, error: null });
  return c.json({ ok: true, queued: !idle });
}));

// "Está bom" -> abre o PR
app.post('/api/tasks/:id/approve', withTask(['awaiting'], async (t, id, c) => {
  try { return c.json({ url: await openPr(id) }); }
  catch (e: any) {
    const msg = `Falha ao abrir PR: ${e.stderr || e.message}`;
    logEvent(id, 'error', msg);
    return bad(c, msg, 500);
  }
}));

// ---- teste ao vivo (o Metro roda na pasta de trabalho do agente) ----
app.get('/api/preview', (c) => c.json(getPreview()));
app.post('/api/tasks/:id/preview', async (c) => {
  try { return c.json(await startPreview(Number(c.req.param('id')))); }
  catch (e: any) { return bad(c, e.message, 409); }
});
app.delete('/api/preview', async (c) => {
  try { await stopPreview(); return c.json({ ok: true }); }
  catch (e: any) { return bad(c, e.message, 500); }
});

app.get('/api/tasks/:id/diff', async (c) => c.text(await taskDiff(Number(c.req.param('id'))).catch(() => '')));
app.post('/api/tasks/:id/images', async (c) => {
  const id = Number(c.req.param('id'));
  if (!get('SELECT 1 AS x FROM tasks WHERE id = ?', id)) return bad(c, 'Tarefa não encontrada.', 404);
  linkImages(id, validIds((await c.req.json().catch(() => ({}))).ids));
  return c.json(parseTask(get('SELECT * FROM tasks WHERE id = ?', id)));
});
app.delete('/api/tasks/:id/images/:uid', (c) => { unlinkImage(Number(c.req.param('id')), c.req.param('uid')); return c.json({ ok: true }); });

app.get('/api/tasks/:id/events', (c) =>
  c.json(all('SELECT * FROM events WHERE task_id = ? AND id > ? ORDER BY id', Number(c.req.param('id')), Number(c.req.query('since') ?? 0))));

cleanupUploads();
const WEB_DIST = new URL('../web/dist', import.meta.url).pathname;
if (!existsSync(WEB_DIST)) console.warn('web/dist não existe: rode "npm run build" (ou use "npm run dev").');
app.get('/tarefa', (c) => c.redirect('/tarefa/' + (c.req.url.includes('?') ? '?' + c.req.url.split('?')[1] : '')));
app.use('/*', serveStatic({ root: relative(process.cwd(), WEB_DIST) || '.' }));

startQueue();
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, async () => { await stopPreview().catch(() => {}); process.exit(0); });
const port = Number(process.env.PORT ?? 4317);
serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => console.log(`boardvis em http://localhost:${port}`));
