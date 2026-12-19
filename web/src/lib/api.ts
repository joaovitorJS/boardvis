export type Review = {
  approved: boolean;
  summary: string;
  checks?: string[];
  issues?: { severity: 'blocker' | 'minor'; file?: string; description: string }[];
};
export type Task = {
  created_at: string; archived_at: string | null; id: number; project_id: number; title: string; description: string; status: string;
  model: string | null; suggested_model: string | null; suggestion_reason: string | null;
  branch: string | null; worktree: string | null; session_id: string | null; cycles: number;
  review: Review | null; review_json?: string | null; pr_url: string | null; error: string | null;
  review_session_id: string | null; cost_usd: number;
  images?: { id: string; name: string }[]; session_model?: string | null;
};
export type Project = {
  id: number; name: string; repo_path: string; base_branch: string; profile: string;
  review_model: string; reviewer_model: string; default_exec_model?: string | null; allowed_tools: string; max_cycles: number;
  setup_command: string | null; preview_command: string | null; preview_host: string | null;
};
export type Preview = {
  taskId: number; projectId: number; branch: string;
  status: 'preparing' | 'installing' | 'starting' | 'ready' | 'stopping' | 'error' | 'orphan';
  port: number; url: string | null; qr: string | null; log: string[]; warnings: string[]; error: string | null;
};
export type Profile = { name: string; config_dir: string | null };
export type TaskEvent = { id: number; ts: string; kind: string; text: string; images?: string | null };

export async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data as any).error || r.statusText);
  return data as T;
}
