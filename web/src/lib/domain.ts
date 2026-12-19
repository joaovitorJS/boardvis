export const LANES = [
  { key: 'backlog', label: 'Backlog', sub: 'o agente não executa daqui', statuses: ['backlog'], empty: 'Guarde ideias aqui. Nada é executado até você mover para “Para fazer”.', muted: true },
  { key: 'todo', label: 'Para fazer', statuses: ['todo'], empty: 'Mova do backlog o que está pronto para o agente.' },
  { key: 'doing', label: 'Em andamento', statuses: ['ready', 'running', 'reviewing'], empty: 'Nada rodando agora.' },
  { key: 'awaiting', label: 'Para você revisar', statuses: ['awaiting'], empty: 'Quando o agente terminar, aparece aqui.', attn: true },
  { key: 'done', label: 'Concluídas', statuses: ['pr_open'], empty: 'PRs abertos aparecem aqui.' },
  { key: 'failed', label: 'Precisa de atenção', statuses: ['failed'], empty: '', hideEmpty: true },
] as const;

const MODEL_NAMES: Record<string, string> = {
  'claude-haiku-5-5': 'Haiku', 'claude-sonnet-5-5': 'Sonnet', 'claude-opus-5-5': 'Opus', 'grok-4.7': 'Grok 4.7',
  'gemini-helium-medium': 'Gemini Helium (médio)', 'gemini-helium-high': 'Gemini Helium (alto)',
  'gemini-4-hydrogen-medium': 'Gemini Hydrogen (médio)', 'gemini-4-hydrogen-high': 'Gemini Hydrogen (alto)',
};
/** Qual CLI roda o modelo: o mesmo critério do servidor (src/claude.ts). */
export type Engine = 'claude' | 'grok' | 'agy';
export const engineOf = (m?: string | null): Engine => (m?.startsWith('grok') ? 'grok' : m?.startsWith('gemini-') ? 'agy' : 'claude');
/** Nome curto, para quando o agente já está escolhido ao lado (ex.: "Helium (médio)"). */
export const modelShort = (m?: string | null) => modelName(m).replace(/^Gemini /, '');
export const modelName = (m?: string | null) => (m && MODEL_NAMES[m]) || m || 'Sem modelo';

/** "há 5 min", "há 3 h", "há 2 d" a partir do timestamp UTC do SQLite. */
export function ago(ts?: string | null): string {
  if (!ts) return '';
  const min = Math.max(0, Math.round((Date.now() - new Date(ts.replace(' ', 'T') + 'Z').getTime()) / 60000));
  if (min < 1) return 'agora';
  if (min < 60) return `há ${min} min`;
  if (min < 60 * 24) return `há ${Math.round(min / 60)} h`;
  return `há ${Math.round(min / 60 / 24)} d`;
}
export const usd = (n: number) => `US$ ${n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const STATUS_TXT: Record<string, string> = {
  backlog: 'Backlog', todo: 'Para fazer', ready: 'Na fila', running: 'Executando', reviewing: 'Revisando',
  awaiting: 'Pronta para você', pr_open: 'PR aberto', failed: 'Falhou',
};
export const statusTone = (s: string) =>
  ({ failed: 'bad', awaiting: 'acc', pr_open: 'ok', running: 'run', ready: 'run', reviewing: 'rev' } as Record<string, string>)[s] ?? '';
