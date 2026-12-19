import { spawn, type ChildProcess } from 'node:child_process';
import { logEvent } from './db.ts';

export const MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'];
/** Modelos que rodam pelo CLI `grok` (xAI), não pelo Claude Code. Só para executar tarefas: sugestão, revisão, assistente e PR continuam no Claude. */
export const GROK_MODELS = ['grok-4.7'];
export const TASK_MODELS = [...MODELS, ...GROK_MODELS];
export const isGrok = (model?: string | null) => !!model && GROK_MODELS.includes(model);

export type RunOpts = {
  configDir: string | null;
  cwd: string;
  model: string;
  prompt: string;
  taskId?: number;          // se informado, grava o progresso em events
  resume?: string | null;
  permissionMode?: string;
  allowedTools?: string;
  disallowedTools?: string;
  appendSystemPrompt?: string;
  addDirs?: string[];       // pastas extras que o agente pode ler (ex.: as imagens anexadas)
  schema?: object;
  timeoutMs?: number;
  onSession?: (id: string) => void;   // chamado assim que o Claude informa a sessão (antes de terminar)
};

export type RunResult = {
  ok: boolean;
  cancelled: boolean;
  text: string;
  structured: any;
  sessionId: string | null;
  costUsd: number | null;
  error?: string;
};

const children = new Map<number, ChildProcess>();
const cancelled = new Set<number>();

export function cancelTask(taskId: number): boolean {
  const c = children.get(taskId);
  if (!c) return false;
  cancelled.add(taskId);
  c.kill('SIGTERM');
  return true;
}

function brief(input: any): string {
  if (!input) return '';
  const v = input.command ?? input.file_path ?? input.path ?? input.target_directory ?? input.pattern ?? input.description ?? JSON.stringify(input);
  return String(v).replace(/\s+/g, ' ').slice(0, 160);
}

const GROK_READ_ONLY = 'Bash(ls:*),Bash(cat:*),Bash(head:*),Bash(tail:*),Bash(wc:*),Bash(pwd:*)';
const GROK_RULES = 'Permissões: comandos fora da lista permitida são recusados e encerram a execução. Rode um comando por vez, sem encadear com &&, ; ou |, e sem echo nem redirecionamentos (>). Para ler arquivos use as ferramentas Read, Glob e Grep em vez de cat/ls.';

/** Nome da ferramenta no evento tool_call do Grok: `readToolCall` → `Read`. */
const grokTool = (key: string) => { const n = key.replace(/ToolCall$/, ''); return n.charAt(0).toUpperCase() + n.slice(1); };

export function runClaude(o: RunOpts): Promise<RunResult> {
  return new Promise((resolve) => {
    const grok = isGrok(o.model);
    const bin = grok ? 'grok' : 'claude';
    const args = ['-p', '--output-format', 'stream-json', '--model', o.model];
    const env = { ...process.env };
    if (grok) {
      // O `acceptEdits` do Grok não autoriza edições sem terminal: sem regra explícita ele nega Edit/Write. Quem edita precisa listá-las.
      const deny = (o.disallowedTools ?? '').split(',').map((t) => t.trim());
      const edits = ['Edit', 'Write'].filter((t) => !deny.includes(t));
      // O Claude Code libera por padrão comandos de leitura (ls, cat…); o Grok confere cada trecho de um comando encadeado e não tem esse padrão.
      const allow = [o.allowedTools, o.allowedTools ? GROK_READ_ONLY : '', ...edits].filter(Boolean).join(',');
      if (allow) args.push(`--allowed-tools=${allow}`);
      // Sem --add-dir: o Grok não aceita pastas extras na sessão, mas o Read dele abre imagens por caminho absoluto.
      args.push('--no-memory');   // sem memória entre sessões: cada tarefa começa só com o que está no quadro e no repositório
      if (o.resume) args.push('--resume', o.resume);
      if (o.appendSystemPrompt) args.push('--rules', `${o.appendSystemPrompt}\n\n${GROK_RULES}`);
      if (o.schema) args.push('--json-schema', JSON.stringify(o.schema));
      delete env.CLAUDE_CONFIG_DIR;   // o Grok usa o próprio login (~/.grok), não os perfis do Claude Code
    } else {
      args.push('--verbose', '--permission-mode', o.permissionMode ?? 'acceptEdits');
      // O Claude Code acrescenta sozinho "Generated with Claude Code" e "Co-Authored-By" a commits e PRs: o usuário não quer nenhum dos dois.
      args.push('--settings', JSON.stringify({ attribution: { commit: '', pr: '' }, includeCoAuthoredBy: false }));
      for (const d of o.addDirs ?? []) args.push('--add-dir', d);
      if (o.resume) args.push('--resume', o.resume);
      if (o.allowedTools) args.push(`--allowed-tools=${o.allowedTools}`);
      if (o.disallowedTools) args.push(`--disallowed-tools=${o.disallowedTools}`);
      if (o.appendSystemPrompt) args.push('--append-system-prompt', o.appendSystemPrompt);
      if (o.schema) args.push('--json-schema', JSON.stringify(o.schema));
      if (o.configDir) env.CLAUDE_CONFIG_DIR = o.configDir;
      else delete env.CLAUDE_CONFIG_DIR;
    }

    const child = spawn(bin, args, { cwd: o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    if (o.taskId) children.set(o.taskId, child);
    const timer = o.timeoutMs ? setTimeout(() => { res.error = `Tempo esgotado (${Math.round(o.timeoutMs! / 1000)}s).`; child.kill('SIGTERM'); }, o.timeoutMs) : null;

    const res: RunResult = { ok: false, cancelled: false, text: '', structured: null, sessionId: null, costUsd: null };
    let buf = '';
    let stderr = '';

    const handle = (line: string) => {
      if (!line.trim()) return;
      let ev: any;
      try { ev = JSON.parse(line); } catch { return; }
      // O CLI informa na partida qual modelo realmente subiu: fica no chat como prova de quem está executando.
      if (ev.type === 'system' && ev.subtype === 'init' && o.taskId && ev.model) logEvent(o.taskId, 'phase', `Rodando com ${ev.model} (CLI ${bin})`);
      if (ev.session_id) {
        if (res.sessionId !== ev.session_id) o.onSession?.(ev.session_id);
        res.sessionId = ev.session_id;
      }
      if (ev.type === 'assistant') {
        for (const b of ev.message?.content ?? []) {
          if (o.taskId && b.type === 'text' && b.text?.trim()) logEvent(o.taskId, 'text', b.text);
          if (o.taskId && b.type === 'tool_use') logEvent(o.taskId, 'tool', `${b.name}: ${brief(b.input)}`);
        }
      } else if (grok && ev.type === 'tool_call' && ev.subtype === 'started') {
        const key = Object.keys(ev.tool_call ?? {})[0];
        if (o.taskId && key) {
          // Ferramentas "genéricas" chegam como function: {name, arguments (JSON em texto)}; as principais, como readToolCall: {args}.
          let name = grokTool(key), args = ev.tool_call[key]?.args;
          if (key === 'function') { name = String(ev.tool_call.function?.name ?? 'função'); try { args = JSON.parse(ev.tool_call.function?.arguments ?? '{}'); } catch { args = null; } }
          logEvent(o.taskId, 'tool', `${name}: ${brief(args ?? {})}`);
        }
      } else if (ev.type === 'result') {
        res.ok = !ev.is_error && ev.subtype === 'success';
        res.text = typeof ev.result === 'string' ? ev.result : '';
        res.structured = ev.structured_output ?? null;
        res.costUsd = ev.total_cost_usd ?? null;
        if (!res.ok) res.error = res.text || ev.subtype || 'erro desconhecido';
      }
    };

    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    child.stderr.on('data', (d) => {
      const t = d.toString(); stderr += t;
      // O Grok avisa no stderr quando nega uma ação sem regra de permissão: sem isso a tarefa pareceria só "incompleta".
      if (grok && o.taskId) for (const l of t.split('\n')) if (/^permission required/i.test(l.trim())) logEvent(o.taskId, 'tool', `Negado pelo Grok: ${l.trim().replace(/^permission required:\s*/i, '')}`);
    });
    child.on('error', (e) => { res.error = `não consegui iniciar o ${bin}: ${e.message}`; resolve(res); });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      handle(buf);
      if (o.taskId) {
        children.delete(o.taskId);
        if (cancelled.delete(o.taskId)) res.cancelled = true;
      }
      if (!res.ok && res.error?.startsWith('Tempo esgotado')) { /* mantém a mensagem do timeout */ }
      if (grok && !res.ok && /\b402\b|run out of credits|spending-limit|Grok subscription/i.test(`${res.error ?? ''} ${stderr}`))
        res.error = 'O Grok recusou: a conta dele está sem créditos ou sem assinatura (erro 402). Adicione créditos em grok.com ou use um modelo Claude nesta tarefa.';
      if (!res.ok && !res.error) {
        // O Grok encerra sem "result" quando nega uma ação (não há como pedir aprovação): explica qual e onde liberar.
        const denied = grok ? stderr.match(/permission required: (.+?) was not run/i)?.[1] : null;
        res.error = denied
          ? `O Grok tentou usar algo que não está nas ferramentas permitidas do projeto e parou: ${denied}. Se for seguro, libere em Ajustes → ferramentas permitidas e execute de novo.`
          : stderr.trim().slice(-800) || `${bin} saiu com código ${code}`;
      }
      // Sem structured_output, tenta extrair JSON do texto final.
      if (res.ok && !res.structured && o.schema) {
        const m = res.text.match(/\{[\s\S]*\}/);
        if (m) { try { res.structured = JSON.parse(m[0]); } catch { /* ignora */ } }
      }
      resolve(res);
    });

    child.stdin.on('error', () => { /* processo pode morrer antes */ });
    child.stdin.end(o.prompt);
  });
}
