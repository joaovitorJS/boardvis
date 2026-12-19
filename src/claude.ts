import { spawn, type ChildProcess } from 'node:child_process';
import { logEvent } from './db.ts';

export const MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'];
/** Modelos que rodam pelo CLI `grok` (xAI), não pelo Claude Code. Só para executar tarefas: sugestão, revisão, assistente e PR continuam no Claude. */
export const GROK_MODELS = ['grok-4.7'];
/** Modelos do Antigravity CLI (`agy`, Google). Os sufixos são o esforço de raciocínio; `agy models` lista os disponíveis. Também só para executar tarefas. */
export const AGY_MODELS = ['gemini-helium-medium', 'gemini-helium-high', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high'];
export const TASK_MODELS = [...MODELS, ...GROK_MODELS, ...AGY_MODELS];
export type Engine = 'claude' | 'grok' | 'agy';
/** Qual CLI roda o modelo. Valores antigos (ex.: "claude" gravado em session_model) caem em Claude. */
export const engineOf = (model?: string | null): Engine => (model && GROK_MODELS.includes(model) ? 'grok' : model && AGY_MODELS.includes(model) ? 'agy' : 'claude');
export const isGrok = (model?: string | null) => engineOf(model) === 'grok';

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
  const v = input.command ?? input.CommandLine ?? input.file_path ?? input.path ?? input.Path ?? input.AbsolutePath ?? input.target_directory ?? input.pattern ?? input.description ?? JSON.stringify(input);
  return String(v).replace(/\s+/g, ' ').slice(0, 160);
}

const GROK_READ_ONLY = 'Bash(ls:*),Bash(cat:*),Bash(head:*),Bash(tail:*),Bash(wc:*),Bash(pwd:*)';
const GROK_RULES = 'Permissões: comandos fora da lista permitida são recusados e encerram a execução. Rode um comando por vez, sem encadear com &&, ; ou |, e sem echo nem redirecionamentos (>). Para ler arquivos use as ferramentas Read, Glob e Grep em vez de cat/ls.';

// Antigravity: as regras vão por --settings (só desta execução). A lista `allow` só confere o PRIMEIRO comando de uma cadeia (`ls && rm x` passa com `command(ls)`),
// mas `deny` vale para a cadeia inteira: por isso o que o projeto exclui de propósito (push, rebase, reset…) entra como deny. Leitura simples (whoami, pwd…) já passa sem regra.
const AGY_DENY = ['git push', 'git rebase', 'git reset', 'git branch -D', 'git branch -d', 'git branch -m', 'git branch -M', 'sudo', 'rm -rf', 'rm -fr', 'curl', 'wget', 'ssh', 'scp'];
// Leitura que o agente usa o tempo todo e que a lista do projeto não precisa repetir (git branch -a, git rev-parse HEAD…). Apagar/renomear branch fica em AGY_DENY.
const AGY_READ_ONLY = ['ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'git branch', 'git rev-parse', 'git rev-list', 'git ls-files', 'git blame', 'git grep', 'git describe'];
const AGY_RULES = 'Regras de execução: comandos fora da lista permitida são recusados. Para criar ou editar arquivos use as ferramentas de arquivo, nunca echo nem redirecionamentos (>). Nunca use git push, git rebase nem git reset.';
export function agyPermissions(allowedTools?: string) {
  const allow = new Set(AGY_READ_ONLY.map((c) => `command(${c})`));
  // Formato do projeto (Claude): Bash(git status:*) → command(git status)
  for (const t of (allowedTools ?? '').split(',')) { const m = t.trim().match(/^Bash\((.+?)(?::\*)?\)$/); if (m) allow.add(`command(${m[1].trim()})`); }
  return { allow: [...allow], deny: AGY_DENY.map((c) => `command(${c})`) };
}

/** Nome da ferramenta no evento tool_call do Grok: `readToolCall` → `Read`. */
const grokTool = (key: string) => { const n = key.replace(/ToolCall$/, ''); return n.charAt(0).toUpperCase() + n.slice(1); };

export function runClaude(o: RunOpts): Promise<RunResult> {
  return new Promise((resolve) => {
    const engine = engineOf(o.model);
    const grok = engine === 'grok', agy = engine === 'agy';
    const bin = agy ? 'agy' : grok ? 'grok' : 'claude';
    // O agy não lê o prompt do stdin: ele vai preso à flag (-p=...), senão o parser toma a flag seguinte como prompt.
    const agyPrompt = `${o.appendSystemPrompt ? `${o.appendSystemPrompt}\n\n` : ''}${AGY_RULES}\n\n---\n\n${o.prompt}`;
    const args = agy ? [`-p=${agyPrompt}`, '--output-format', 'stream-json', '--model', o.model] : ['-p', '--output-format', 'stream-json', '--model', o.model];
    const env = { ...process.env };
    if (agy) {
      args.push('--mode', 'accept-edits', '--settings', JSON.stringify({ permissions: agyPermissions(o.allowedTools) }));
      if (o.resume) args.push('--conversation', o.resume);
      if (o.schema) args.push('--json-schema', JSON.stringify(o.schema));
      delete env.CLAUDE_CONFIG_DIR;   // o agy usa o próprio login (~/.gemini), não os perfis do Claude Code
    } else if (grok) {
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
    const agyText = new Map<number, string>();   // texto da resposta chega em pedaços (text_delta) por passo
    const agySeen = new Set<number>();
    let agyLastCmd = '';

    const handle = (line: string) => {
      if (!line.trim()) return;
      let ev: any;
      try { ev = JSON.parse(line); } catch { return; }
      if (agy) {
        if (ev.event === 'init') {
          if (o.taskId && ev.init?.model) logEvent(o.taskId, 'phase', `Rodando com ${ev.init.model} (CLI agy)`);
        } else if (ev.event === 'step_update') {
          const s = ev.step_update ?? {};
          if (s.conversation_id && res.sessionId !== s.conversation_id) { res.sessionId = s.conversation_id; o.onSession?.(s.conversation_id); }
          if (s.step_type === 'tool' && !agySeen.has(s.step_index)) {
            agySeen.add(s.step_index);
            if (s.tool_name === 'run_command') agyLastCmd = brief(s.tool_info?.parameters);
            if (o.taskId) logEvent(o.taskId, 'tool', `${s.tool_name}: ${brief(s.tool_info?.parameters)}`);
          } else if (s.step_type === 'agent_response') {
            agyText.set(s.step_index, (agyText.get(s.step_index) ?? '') + (s.text_delta ?? ''));
            if (s.state === 'DONE') { const t = (agyText.get(s.step_index) ?? '').trim(); agyText.delete(s.step_index); if (o.taskId && t) logEvent(o.taskId, 'text', t); }
          }
        } else if (ev.event === 'result') {
          const r = ev.result ?? {};
          if (r.conversation_id && res.sessionId !== r.conversation_id) { res.sessionId = r.conversation_id; o.onSession?.(r.conversation_id); }
          res.ok = r.status === 'SUCCESS';
          res.text = typeof r.response === 'string' ? r.response : '';
          res.structured = r.structured_output ?? null;
          if (!res.ok) res.error = typeof r.error === 'string' ? r.error : r.error ? JSON.stringify(r.error) : String(r.status ?? 'erro desconhecido');
        }
        return;
      }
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
      if (agy && o.taskId) for (const l of t.split('\n')) if (/auto-denied/i.test(l)) logEvent(o.taskId, 'tool', `Negado pelo Antigravity: ${agyLastCmd || 'um comando fora da lista permitida'}`);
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
      if (agy) {
        // Comando fora da lista: o agy nega em silêncio. Termina com SUCCESS e resposta vazia, e o aviso só aparece no stderr.
        if (res.ok && !res.text.trim() && /auto-denied/i.test(stderr)) {
          res.ok = false;
          res.error = `O Antigravity tentou rodar um comando fora da lista permitida do projeto e parou sem resposta${agyLastCmd ? `: ${agyLastCmd}` : ''}. Se for seguro, libere em Ajustes → ferramentas permitidas e execute de novo.`;
        }
        if (!res.ok && /quota|rate.?limit|exhaust|resource_exhausted|\b429\b/i.test(`${res.error ?? ''} ${stderr}`))
          res.error = 'O Antigravity recusou: a cota acabou ou o limite de uso foi atingido. Veja `agy usage` no terminal, espere o reset ou use outro modelo nesta tarefa.';
      }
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
    child.stdin.end(agy ? '' : o.prompt);
  });
}
