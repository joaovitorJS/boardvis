import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { Icon } from './Icon';

type Win = { percent: number; resets_at: string | null; expired: boolean } | null;
type Usage = { profile: string; available: boolean; refreshed?: boolean; fetched_at?: string | null; five_hour?: Win; seven_day?: Win; models?: ({ name: string } & NonNullable<Win>)[] };

const fmtReset = (iso: string | null, longRange: boolean) => {
  if (!iso) return '';
  const d = new Date(iso), ms = d.getTime() - Date.now();
  const left = ms <= 0 ? '' : ms < 36e5 ? `${Math.max(1, Math.round(ms / 6e4))} min` : ms < 864e5 ? `${Math.floor(ms / 36e5)} h ${String(Math.round((ms % 36e5) / 6e4)).padStart(2, '0')} min` : `${Math.floor(ms / 864e5)} d ${Math.round((ms % 864e5) / 36e5)} h`;
  const when = d.toLocaleString('pt-BR', longRange ? { weekday: 'long', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' });
  return left ? `Reinicia em ${left} (${when})` : `Reiniciou ${when}`;
};
const age = (iso?: string | null) => {
  if (!iso) return null;
  const m = Math.round((Date.now() - Date.parse(iso)) / 6e4);
  return m < 1 ? 'agora há pouco' : m < 60 ? `há ${m} min` : m < 1440 ? `há ${Math.round(m / 60)} h` : `há ${Math.round(m / 1440)} d`;
};

function Meter({ label, w, long }: { label: string; w: Win | undefined; long?: boolean }) {
  if (!w) return <div className="usage-row"><div className="usage-h"><b>{label}</b><span className="muted">sem dado</span></div></div>;
  const pct = w.expired ? 0 : Math.min(100, w.percent);
  const level = w.expired ? 'ok' : pct >= 90 ? 'crit' : pct >= 70 ? 'warn' : 'ok';
  const note = level === 'crit' ? 'Quase no limite' : level === 'warn' ? 'Atenção' : '';
  return (
    <div className="usage-row">
      <div className="usage-h"><b>{label}</b><span className={`usage-p ${level}`}>{w.expired ? 'janela reiniciada' : `${pct}% usado`}</span></div>
      <div className={`meter ${level}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}><i style={{ width: `${pct}%` }} /></div>
      <div className="usage-f"><span>{fmtReset(w.resets_at, !!long)}</span>{note && <span className={`usage-n ${level}`}>{note}</span>}</div>
    </div>
  );
}

/** Uso do plano do perfil: sessão de 5 horas e semana. */
export function UsageDialog({ profile, onClose }: { profile: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [u, setU] = useState<Usage | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    setBusy(true); setErr('');
    try { setU(await api<Usage>('POST', `/api/usage/${encodeURIComponent(profile)}/refresh`)); }
    catch (e: any) { setErr(e.message); }
    finally { setBusy(false); }
  };
  useEffect(() => {
    const d = ref.current!; if (!d.open) d.showModal();
    const c = () => onClose(); d.addEventListener('close', c);
    api<Usage>('GET', `/api/usage/${encodeURIComponent(profile)}`).then(setU).catch((e) => setErr(e.message));
    return () => d.removeEventListener('close', c);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const old = u?.fetched_at && Date.now() - Date.parse(u.fetched_at) > 30 * 6e4;
  return (
    <dialog ref={ref} className="dialog">
      <form method="dialog">
        <div className="dh"><h2>Uso do plano · {profile}</h2><p>Limites da conta usada por este perfil do Claude Code.</p></div>
        <div className="db">
          {err && <p className="help bad-text" role="alert">{u ? err : `Não consegui ler o uso: ${err}`}</p>}
          {!u && !err && <p className="help">Carregando…</p>}
          {u && !u.available && <p className="help">Este perfil ainda não tem dados de uso. Eles aparecem depois de usar o Claude Code com ele.</p>}
          {u?.available && <>
            <Meter label="Sessão de 5 horas" w={u.five_hour} />
            <Meter label="Semana" w={u.seven_day} long />
            {!!u.models?.length && <div className="usage-models">{u.models.map((m) => <span key={m.name} className="chip">{m.name}: {m.expired ? 0 : m.percent}% na semana</span>)}</div>}
            <p className="help">Dado lido {age(u.fetched_at) ?? 'sem data'}.{u.refreshed === false ? ' O Claude Code não renovou agora: ele limita consultas seguidas, tente de novo em alguns minutos.' : ''}{old ? ' Está desatualizado: ele só se renova quando o Claude Code deste perfil é usado.' : ''}</p>
          </>}
        </div>
        <div className="df">
          <button className="btn big" type="button" onClick={refresh} disabled={busy} aria-busy={busy}><Icon name="retry" />{busy ? 'Atualizando…' : 'Atualizar'}</button>
          <button className="btn big primary" type="submit">Fechar</button>
        </div>
      </form>
    </dialog>
  );
}
