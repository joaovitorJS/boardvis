/**
 * Separa um texto em trechos "português" e "inglês" para a voz sintetizada pronunciar termos técnicos direito.
 * Heurística pensada para texto de desenvolvimento: glossário de termos + padrões de código (camelCase, snake_case, arquivos, caminhos).
 * Sem imports, para poder ser testado fora do navegador.
 */
export type Seg = { text: string; en: boolean };

const TERMS = new Set(`commit branch merge rebase fetch push pull request deploy build lint linter typecheck typescript javascript react native expo metro
node pnpm npm yarn git github gitlab claude haiku sonnet opus docker postgres drizzle fastify zustand vitest prettier oxlint turborepo monorepo worktree
stash checkout diff hash hook hooks store state props component components backend frontend fullstack endpoint endpoints handler middleware schema
migration migrations seed cache cron webhook cli sdk bug bugs fix feature refactor debug framework server client app apps dashboard header footer layout
grid scroll swipe drag drop toggle badge button modal dialog toast dropdown placeholder loading skeleton fallback timeout retry callback async await
promise query mutation token tokens login logout issue issues review reviewer approve draft label assignee template core utils helper helpers overflow
padding margin flex hover focus ring tag tags log logs mock mocks stub spec specs setup script scripts package packages workspace lock file files
path home mobile web tablet release rollback hotfix staging production main master origin upstream remote local clone fork tag blocks block
screen screens tab tabs link links input inputs output outputs default config configs env enum interface type types class object array string
test number boolean null undefined return export import default const let var function useState useEffect boardvis`.split(/\s+/));

const EXT: Record<string, string> = { tsx: 't s x', ts: 't s', jsx: 'j s x', js: 'j s', mjs: 'm j s', json: 'jay son', md: 'm d', css: 'c s s', html: 'h t m l',
  yml: 'yaml', yaml: 'yaml', py: 'p y', sh: 'shell', lock: 'lock', env: 'env', sql: 's q l', toml: 'toml', svg: 's v g', png: 'p n g' };

const FILE = /^[\w@./-]*[\w-]\.(tsx|ts|jsx|js|mjs|json|md|css|html|yml|yaml|py|sh|lock|env|sql|toml|svg|png)$/i;

/** Expande identificadores de código para o que se fala: lifeBlocks -> "life Blocks", a/b.ts -> "a slash b dot t s". */
export function spoken(token: string): string {
  let t = token;
  const m = t.match(/\.([A-Za-z]+)$/);
  if (m && EXT[m[1].toLowerCase()] !== undefined && FILE.test(t)) t = `${t.slice(0, -m[0].length)} dot ${EXT[m[1].toLowerCase()]}`;
  return t.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/\//g, ' slash ').replace(/\./g, ' dot ').replace(/@/g, ' at ').replace(/\s+/g, ' ').trim();
}

const core = (w: string) => w.replace(/^[^\p{L}\p{N}_@./-]+|[^\p{L}\p{N}_]+$/gu, '');
const stem = (w: string) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

function isEnglish(raw: string): boolean {
  const w = core(raw);
  if (!w || /[À-ÿ]/.test(w)) return false;                       // acento = português
  if (FILE.test(w)) return true;                                 // settings.tsx, apps/mobile/src/a.ts
  if (/[a-z][A-Z]/.test(w) || /_/.test(w)) return true;          // camelCase, snake_case
  if (/\//.test(w) && /^[\w@.-]+(\/[\w@.-]+)+$/.test(w)) return true;   // caminhos
  if (/^[a-z0-9]+(-[a-z0-9]+)+$/i.test(w)) return w.split('-').some((p) => TERMS.has(p.toLowerCase()) || TERMS.has(stem(p.toLowerCase()))) || w.split('-').length >= 3;
  const l = w.toLowerCase();
  return TERMS.has(l) || TERMS.has(stem(l));
}

export function segments(text: string): Seg[] {
  const out: Seg[] = [];
  const push = (t: string, en: boolean) => { if (!t) return; const last = out[out.length - 1]; if (last && last.en === en) last.text += t; else out.push({ text: t, en }); };
  let pendingSpace = '';
  for (const tok of text.split(/(\s+)/)) {
    if (!tok) continue;
    if (/^\s+$/.test(tok)) { pendingSpace += tok; continue; }
    const en = isEnglish(tok);
    // pontuação solta (".", "…") fica com o trecho anterior, sem criar um trecho só de sinais
    if (!/[\p{L}\p{N}]/u.test(tok)) { push(pendingSpace + tok, out[out.length - 1]?.en ?? false); pendingSpace = ''; continue; }
    const prev = out[out.length - 1];
    push(pendingSpace, prev ? (en === prev.en ? en : prev.en) : en);   // o espaço entre trechos fica no anterior
    pendingSpace = '';
    push(en ? tok.replace(/^([^\p{L}\p{N}_@./-]*)(.*?)([^\p{L}\p{N}_]*)$/u, (_m, a, b, c) => `${a}${spoken(b)}${c}`) : tok, en);
  }
  push(pendingSpace, out[out.length - 1]?.en ?? false);
  return out;
}
