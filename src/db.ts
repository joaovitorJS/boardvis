import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DATA_DIR = process.env.BOARDVIS_HOME ?? join(homedir(), '.boardvis');
mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(join(DATA_DIR, 'boardvis.db'));

export const DEFAULT_ALLOWED_TOOLS = [
  'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)',
  'Bash(git fetch:*)', 'Bash(git merge:*)', 'Bash(git add:*)',   // atualizar a branch com a base (sem push e sem rebase)
  'Bash(npm:*)', 'Bash(pnpm:*)', 'Bash(yarn:*)', 'Bash(npx:*)', 'Bash(node:*)',
  'Bash(python3:*)', 'Bash(pytest:*)', 'Bash(ls:*)', 'Bash(cat:*)', 'Bash(grep:*)',
  'Bash(rg:*)', 'Bash(find:*)', 'Bash(mkdir:*)',
].join(',');

db.exec(`
CREATE TABLE IF NOT EXISTS profiles (
  name TEXT PRIMARY KEY,
  config_dir TEXT            -- NULL = padrão do claude (~/.claude)
);
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  profile TEXT NOT NULL,
  review_model TEXT NOT NULL DEFAULT 'claude-haiku-5-5',
  allowed_tools TEXT NOT NULL,
  max_cycles INTEGER NOT NULL DEFAULT 3,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'backlog',
  model TEXT,
  suggested_model TEXT,
  suggestion_reason TEXT,
  branch TEXT,
  worktree TEXT,
  session_id TEXT,
  cycles INTEGER NOT NULL DEFAULT 0,
  feedback TEXT,
  review_json TEXT,
  pr_url TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  ts TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  kind TEXT NOT NULL,
  text TEXT NOT NULL
);
`);

// Imagens anexadas (prints, referências). O arquivo fica em DATA_DIR/uploads; a mesma imagem pode servir a mais de uma tarefa.
db.exec(`
CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS task_images (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  sent INTEGER NOT NULL DEFAULT 0,   -- 1 = o agente já recebeu esta imagem na sessão
  PRIMARY KEY (task_id, upload_id)
);
`);
try { db.exec(`ALTER TABLE events ADD COLUMN images TEXT`); } catch { /* já existe */ }

// Migrações leves (colunas novas em bancos já existentes)
for (const col of ['setup_command', 'preview_command', 'preview_host']) {
  try { db.exec(`ALTER TABLE projects ADD COLUMN ${col} TEXT`); } catch { /* já existe */ }
}
try { db.exec(`ALTER TABLE projects ADD COLUMN default_exec_model TEXT`); } catch { /* já existe */ }
try { db.exec(`ALTER TABLE tasks ADD COLUMN session_model TEXT`); } catch { /* já existe */ }   // modelo que criou session_id (Claude e Grok têm sessões separadas)
// Sessões anteriores ao Grok foram todas do Claude.
db.exec(`UPDATE tasks SET session_model = 'claude' WHERE session_model IS NULL AND session_id IS NOT NULL`);
try { db.exec(`ALTER TABLE projects ADD COLUMN reviewer_model TEXT NOT NULL DEFAULT 'claude-sonnet-5-5'`); } catch { /* já existe */ }
for (const [col, type] of [['review_session_id', 'TEXT'], ['cost_usd', 'REAL NOT NULL DEFAULT 0'], ['archived_at', 'TEXT']]) {
  try { db.exec(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`); } catch { /* já existe */ }
}

// Perfis = pastas de configuração do Claude Code (~/.claude, ~/.claude-xxx). Detectadas a cada início.
export function detectProfiles() {
  for (const entry of readdirSync(homedir(), { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\.claude(-[\w.-]+)?$/.test(entry.name)) continue;
    const name = entry.name.slice(1);
    const dir = join(homedir(), entry.name);
    db.prepare('INSERT OR IGNORE INTO profiles (name, config_dir) VALUES (?, ?)').run(name, name === 'claude' ? null : dir);
  }
  // Sem nenhuma pasta encontrada, ainda dá para usar o claude padrão.
  db.prepare('INSERT OR IGNORE INTO profiles (name, config_dir) VALUES (?, ?)').run('claude', null);
}
detectProfiles();

export const all = (sql: string, ...p: any[]): any[] => db.prepare(sql).all(...p) as any[];
export const get = (sql: string, ...p: any[]): any => db.prepare(sql).get(...p) as any;
export const run = (sql: string, ...p: any[]) => db.prepare(sql).run(...p);

export function logEvent(taskId: number, kind: string, text: string, images: string[] = []) {
  run('INSERT INTO events (task_id, kind, text, images) VALUES (?, ?, ?, ?)', taskId, kind, text.slice(0, 4000), images.length ? JSON.stringify(images) : null);
}

export function updateTask(id: number, fields: Record<string, any>) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  run(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => fields[k]), id);
}
