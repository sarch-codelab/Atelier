import { useCallback, useEffect, useRef, useState } from 'react';

interface UpdateInfo {
  latest: string;
  notes: string;
  url: string;
  page: string;
  sha256: string;
}

type Phase = 'idle' | 'downloading' | 'ready' | 'installing';

const DISMISS_KEY = 'atelier:update-dismissed';
/** La app de una emisora queda abierta días: se mira el feed seguido. */
const CHECK_EVERY_MS = 30 * 60 * 1000;
/** Al volver a la ventana se revisa, pero no más de una vez cada 5 minutos. */
const FOCUS_GAP_MS = 5 * 60 * 1000;
/** Si la consulta falla (sin red al arrancar, por ejemplo), se reintenta antes. */
const RETRY_MS = 5 * 60 * 1000;

/**
 * Aviso de versión nueva. El feed es un JSON estático publicado en el repo; el
 * proceso principal lo consulta (ver `update:check`) y acá solo se muestra.
 * Si hay un instalador publicado, la app lo descarga sola y lo abre: no hace
 * falta entrar a GitHub.
 */
export function UpdateNotice() {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const lastCheck = useRef(0);

  useEffect(() => {
    let alive = true;
    const api = window.atelier?.update;
    if (!api) return;

    const apply = (result: Awaited<ReturnType<typeof api.check>>) => {
      if (!alive || !result?.ok || !result.available || !result.latest) return;
      try {
        if (window.localStorage.getItem(DISMISS_KEY) === result.latest) return;
      } catch {
        /* sin almacenamiento igual se avisa */
      }
      setInfo({
        latest: result.latest,
        notes: result.notes || '',
        url: result.url || '',
        page: result.page || '',
        sha256: result.sha256 || '',
      });
      // Aviso nativo además de la tarjeta: la ventana puede estar tapada.
      void api.notify({ version: result.latest }).catch(() => {});
    };
    let timer = 0;
    const schedule = (delay: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (alive) check();
      }, delay);
    };
    const check = () => {
      lastCheck.current = Date.now();
      void api
        .check()
        .then((result) => {
          if (!alive) return;
          apply(result);
          schedule(result?.ok ? CHECK_EVERY_MS : RETRY_MS);
        })
        .catch(() => {
          if (alive) schedule(RETRY_MS);
        });
    };
    const onFocus = () => {
      if (Date.now() - lastCheck.current >= FOCUS_GAP_MS) check();
    };

    check();
    window.addEventListener('focus', onFocus);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  useEffect(() => {
    const off = window.atelier?.update?.onProgress?.((payload) => {
      const total = Number(payload.total) || 0;
      setProgress(total ? Math.min(100, Math.round((payload.received / total) * 100)) : 0);
    });
    return () => off?.();
  }, []);

  const download = useCallback(async () => {
    if (!info?.url || !info.sha256) return;
    setError('');
    setProgress(0);
    setPhase('downloading');
    const result = await window.atelier.update.download({
      url: info.url,
      version: info.latest,
      sha256: info.sha256,
    });
    if (!result?.ok) {
      setError(result?.error || 'No se pudo descargar la actualización');
      setPhase('idle');
      return;
    }
    setPhase('ready');
  }, [info]);

  const install = useCallback(async () => {
    setError('');
    setPhase('installing');
    const result = await window.atelier.update.install();
    if (!result?.ok) {
      setError(result?.error || 'No se pudo abrir el instalador');
      setPhase('ready');
    }
  }, []);

  if (!info) return null;

  const dismiss = () => {
    try {
      window.localStorage.setItem(DISMISS_KEY, info.latest);
    } catch {
      /* sin almacenamiento igual se cierra */
    }
    setInfo(null);
  };

  const busy = phase === 'downloading' || phase === 'installing';
  // Sin huella publicada no se ofrece descargar: se puede ver la versión, nada más.
  const installable = Boolean(info.url && info.sha256);

  return (
    <aside className="update-toast" role="status">
      <div className="update-head">
        <strong>Actualización disponible</strong>
        <span className="mono">v{info.latest}</span>
      </div>
      {info.notes && <p className="hint">{info.notes}</p>}

      {phase === 'downloading' && (
        <div className="update-progress">
          <div className="update-progress-bar" style={{ width: `${Math.max(4, progress)}%` }} />
        </div>
      )}

      {error && <p className="hint warn">{error}</p>}
      {phase === 'ready' && (
        <p className="hint">
          sha256 verificado · al instalar reemplaza el ejecutable actual
        </p>
      )}
      {!installable && info.url && (
        <p className="hint warn">El aviso no publica el sha256 del instalador: no se ofrece instalar.</p>
      )}

      <div className="update-actions">
        {phase === 'ready' || phase === 'installing' ? (
          <button className="btn btn-small btn-primary" onClick={install} disabled={busy}>
            {phase === 'installing' ? 'Abriendo…' : 'Instalar'}
          </button>
        ) : installable ? (
          <button className="btn btn-small btn-primary" onClick={download} disabled={busy}>
            {phase === 'downloading' ? `Descargando ${progress}%` : 'Descargar e instalar'}
          </button>
        ) : (
          info.page && (
            <button className="btn btn-small btn-primary" onClick={() => void window.atelier?.update?.open(info.page)}>
              Ver la versión
            </button>
          )
        )}
        <button className="btn btn-small btn-ghost" onClick={dismiss} disabled={phase === 'installing'}>
          Después
        </button>
      </div>
    </aside>
  );
}
