import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import QRCode from 'qrcode';
import { DATA_DIR, get } from './db.ts';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd, maxBuffer: 32 * 1024 * 1024 })).stdout;
const STATE_FILE = join(DATA_DIR, 'preview.json');
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

type Status = 'preparing' | 'installing' | 'starting' | 'ready' | 'stopping' | 'error' | 'orphan';
type Preview = {
  taskId: number; projectId: number; repo: string; branch: string;
  status: Status; port: number; url: string | null; qr: string | null;
  log: string[]; warnings: string[]; error: string | null;
  installed: boolean; setup: string | null; pid: number | null;
  proc?: ChildProcess;
};

let current: Preview | null = loadOrphan();

function persist(p: Preview) {
  writeFileSync(STATE_FILE, JSON.stringify({ taskId: p.taskId, projectId: p.projectId, repo: p.repo, branch: p.branch, port: p.port, pid: p.pid, installed: p.installed, setup: p.setup }));
}
// Se o boardvis reiniciou com um teste ativo, o Metro (processo separado) pode continuar rodando: reassume, com o mesmo QR code.
function loadOrphan(): Preview | null {
  if (!existsSync(STATE_FILE)) return null;
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    const base = { ...s, url: null, qr: null, log: ['O boardvis foi reiniciado; o teste que já estava rodando foi reassumido.'], warnings: [], installed: !!s.installed, setup: s.setup ?? null };
    let alive = false;
    try { if (s.pid) { process.kill(s.pid, 0); alive = true; } } catch { /* processo morreu */ }
    const host = get('SELECT preview_host FROM projects WHERE id = ?', s.projectId)?.preview_host;
    if (alive && host) {
      const p: Preview = { ...base, status: 'ready', error: null, url: `exp://${host}:${s.port}` };
      QRCode.toString(p.url!, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0f172a', light: '#ffffff' } }).then((qr) => { p.qr = qr; }).catch(() => {});
      return p;
    }
    return { ...base, status: 'orphan', log: [], error: alive ? 'O boardvis foi reiniciado com um teste ativo. Toque em “Parar teste” para encerrar o que ficou rodando.' : 'O teste anterior já tinha terminado. Toque em “Parar teste” para limpar.' };
  } catch { return null; }
}

export const getPreview = () => (current ? pub(current) : null);
function pub(p: Preview) {
  const { proc, repo, setup, ...rest } = p;
  return { ...rest, log: p.log.slice(-40) };
}
const push = (p: Preview, line: string) => { const t = line.replace(ANSI, '').trimEnd(); if (t.trim()) { p.log.push(t.slice(0, 300)); if (p.log.length > 200) p.log.shift(); } };

const portFree = (port: number) => new Promise<boolean>((res) => {
  const s = net.createServer();
  s.once('error', () => res(false));
  s.once('listening', () => s.close(() => res(true)));
  s.listen(port, '0.0.0.0');
});
async function freePort() { for (let p = 8090; p < 8190; p++) if (await portFree(p)) return p; throw new Error('Nenhuma porta livre entre 8090 e 8189.'); }

const killGroup = (pid: number | null, sig: NodeJS.Signals) => { if (!pid) return; try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch { /* já morreu */ } } };

function runShell(p: Preview, cmd: string, cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const c = spawn('sh', ['-c', cmd], { cwd, env: { ...process.env, FORCE_COLOR: '0', CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const feed = (d: Buffer) => d.toString().split('\n').forEach((l) => push(p, l));
    c.stdout.on('data', feed); c.stderr.on('data', feed);
    c.on('error', (e) => { push(p, e.message); resolve(1); });
    c.on('close', (code) => resolve(code ?? 1));
  });
}

const LIVE = ['running', 'reviewing', 'awaiting', 'pr_open', 'failed'];
const ENV_FILE = /(^|\/)\.env(\.[\w.-]+)?$/;

/** Parte um arquivo .env em linhas CHAVE=valor (o resto, como comentários, é preservado). */
const envKey = (l: string) => l.match(/^\s*(?:export\s+)?([A-Za-z_][\w.]*)\s*=/)?.[1];
const envVal = (l: string) => l.slice(l.indexOf('=') + 1).trim().replace(/^(['"])(.*)\1$/, '$2');

/** Junta o .env que o agente criou no worktree com o .env real do projeto, sem apagar o que o agente definiu:
 *  - chave que falta no worktree: acrescenta;
 *  - chave vazia no worktree (ex.: cópia do .env.example) e preenchida no original: usa o original;
 *  - EXPO_PUBLIC_*: é configuração pública do app, que o teste no celular precisa idêntica à sua: segue o original. */
export function mergeEnv(original: string, current: string): { text: string; changes: string[] } {
  const src = new Map<string, string>();
  for (const l of original.split('\n')) { const k = envKey(l); if (k) src.set(k, l); }
  const changes: string[] = [];
  const seen = new Set<string>();
  const lines = current.split('\n').map((l) => {
    const k = envKey(l); if (!k) return l;
    seen.add(k);
    const o = src.get(k); if (!o) return l;
    const empty = envVal(l) === '' && envVal(o) !== '';
    if (empty || (k.startsWith('EXPO_PUBLIC_') && envVal(l) !== envVal(o))) { changes.push(k); return o; }
    return l;
  });
  const missing = [...src].filter(([k]) => !seen.has(k)).map(([k, l]) => { changes.push(k); return l; });
  let text = lines.join('\n');
  if (missing.length) text += `${text === '' || text.endsWith('\n') ? '' : '\n'}${missing.join('\n')}\n`;
  return { text, changes };
}

/** Copia para a pasta de trabalho os arquivos .env que o git ignora (e portanto o worktree não tem). Nunca apaga o que já existe lá: ver mergeEnv. */
async function copyEnvFiles(p: Preview, from: string, to: string) {
  const ignored = (await git(from, 'ls-files', '--others', '--ignored', '--exclude-standard').catch(() => '')).split('\n').filter(Boolean);
  for (const f of ignored.filter((f) => ENV_FILE.test(f) && !f.includes('node_modules/'))) {
    const dest = join(to, f);
    try {
      if (!existsSync(dest)) { mkdirSync(dirname(dest), { recursive: true }); copyFileSync(join(from, f), dest); push(p, `Copiado ${f} para a pasta de trabalho.`); continue; }
      const { text, changes } = mergeEnv(readFileSync(join(from, f), 'utf8'), readFileSync(dest, 'utf8'));
      if (!changes.length) continue;
      writeFileSync(dest, text);
      push(p, `Ajustadas ${changes.length} variáveis em ${f} a partir do seu .env: ${changes.join(', ')}.`);
    } catch { /* ignora */ }
  }
}

export async function startPreview(taskId: number) {
  if (current) throw new Error(`Já existe um teste ativo (tarefa #${current.taskId}). Pare-o antes.`);
  const task = get('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new Error('Tarefa não encontrada.');
  const project = get('SELECT * FROM projects WHERE id = ?', task.project_id);
  if (!project.preview_command) throw new Error('Este projeto não tem “comando de preview”. Configure em Ajustes.');
  if (!task.worktree || !existsSync(task.worktree) || !LIVE.includes(task.status))
    throw new Error('A tarefa ainda não começou a ser executada. Assim que o agente iniciar, dá para testar.');

  const port = await freePort();
  const p: Preview = { taskId, projectId: project.id, repo: task.worktree, branch: task.branch, status: 'preparing', port, url: null, qr: null, log: [], warnings: [], error: null,
    installed: false, setup: project.setup_command || null, pid: null };
  current = p; persist(p);
  push(p, `Testando direto da pasta de trabalho do agente: ${task.worktree}`);
  push(p, 'Sua pasta principal não é alterada. O que o agente editar aparece no app sozinho.');

  boot(p, project).catch((e) => { p.status = 'error'; p.error = e.message; push(p, e.message); });
  return pub(p);
}

async function boot(p: Preview, project: any) {
  await copyEnvFiles(p, project.repo_path, p.repo);

  // O worktree nasce sem node_modules: instala uma vez (com o store do pnpm é rápido).
  if (!existsSync(join(p.repo, 'node_modules'))) {
    if (p.setup) {
      p.status = 'installing'; push(p, `Instalando dependências na pasta de trabalho: ${p.setup}`);
      p.installed = true; persist(p);
      const code = await runShell(p, p.setup, p.repo);
      if (current !== p) return;
      if (code !== 0) throw new Error(`A instalação falhou (código ${code}). Veja o log.`);
    } else {
      p.warnings.push('A pasta de trabalho não tem node_modules e o projeto não tem “comando de preparação”. Configure em Ajustes.');
    }
  }
  const changed = (await git(p.repo, 'diff', '--name-only', `${project.base_branch}...HEAD`).catch(() => '')).split('\n');
  if (changed.some((f) => /(^|\/)package\.json$/.test(f)))
    p.warnings.push('Esta tarefa mudou dependências. Se alguma for módulo nativo, o Expo Go pode não abrir: será preciso um novo dev build.');

  p.status = 'starting';
  const cmd = String(project.preview_command).replaceAll('{port}', String(p.port));
  push(p, `Iniciando: ${cmd}`);
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0', BROWSER: 'none', EXPO_NO_TELEMETRY: '1' };
  delete env.CI;
  if (project.preview_host) env.REACT_NATIVE_PACKAGER_HOSTNAME = project.preview_host;
  const proc = spawn('sh', ['-c', cmd], { cwd: p.repo, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  p.proc = proc; p.pid = proc.pid ?? null; persist(p);

  const ready = async (parsed?: string) => {
    if (p.status === 'ready' || current !== p) return;
    const url = project.preview_host ? `exp://${project.preview_host}:${p.port}` : parsed ?? `exp://localhost:${p.port}`;
    p.url = url;
    p.qr = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0f172a', light: '#ffffff' } });
    p.status = 'ready';
    push(p, `Pronto: ${url}`);
  };
  const feed = (d: Buffer) => d.toString().split('\n').forEach((raw) => {
    push(p, raw);
    const m = raw.replace(ANSI, '').match(/(exp:\/\/[\w.\-]+:\d+)/);
    if (p.status !== 'starting') return;
    const clean = raw.replace(ANSI, '');
    if (m) ready(m[1]);
    // Fora do modo interativo o Expo não imprime a URL exp://: o Metro de pé já basta (a URL vem do host configurado).
    else if (/Waiting on https?:\/\/|Logs for your project will appear/.test(clean)) ready();
  });
  proc.stdout!.on('data', feed); proc.stderr!.on('data', feed);
  proc.on('exit', (code) => {
    if (current === p && p.status !== 'stopping') { p.status = 'error'; p.error = `O Metro encerrou (código ${code}). Veja o log.`; }
  });
  // Se o Expo não imprimir a URL (ex.: modo não interativo), monta a partir do host configurado.
  setTimeout(() => { if (current === p && p.status === 'starting' && project.preview_host) ready(); }, 45_000);
}

export async function stopPreview(taskId?: number) {
  const p = current;
  if (!p || (taskId != null && p.taskId !== taskId)) return;
  p.status = 'stopping';
  killGroup(p.pid, 'SIGTERM');
  setTimeout(() => killGroup(p.pid, 'SIGKILL'), 3000).unref();
  current = null;
  rmSync(STATE_FILE, { force: true });
}

export const previewTaskId = () => current?.taskId ?? null;
