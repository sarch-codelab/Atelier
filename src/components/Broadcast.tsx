import { useEffect, useState } from 'react';
import { engine } from '../engine/engine';
import { clock } from '../engine/media';
import { addLog, setStream } from '../state/store';
import { useStore } from '../state/useStore';
import type { EncoderProbe } from '../types';

const PRESETS = [
  { label: 'YouTube', url: 'rtmp://a.rtmp.youtube.com/live2' },
  { label: 'Twitch', url: 'rtmp://live.twitch.tv/app' },
  { label: 'Facebook', url: 'rtmps://live-api-s.facebook.com:443/rtmp' },
  { label: 'Nginx / Wowza', url: 'rtmp://192.168.0.10:1935/live' },
];

export function BroadcastModal({ onClose, onOpenSettings }: { onClose: () => void; onOpenSettings: () => void }) {
  const state = useStore();
  const [probe, setProbe] = useState<EncoderProbe | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    window.atelier?.encoder
      .probe()
      .then(setProbe)
      .catch(() => setProbe(null));
  }, []);

  const live = engine.streaming;
  const retrying = engine.isStreamRetrying();
  const destination = `${state.stream.url.trim().replace(/\/+$/, '')}${state.stream.key.trim() ? '/•••' : ''}`;

  const start = async () => {
    setError(null);
    setBusy(true);
    try {
      const result = await engine.startStreaming();
      if (!result.ok && result.error) {
        setError(result.error);
        addLog('error', result.error);
      }
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      const result = await engine.stopStreaming();
      if (!result.ok && result.error) setError(result.error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal">
        <header className="modal-head">
          <h2>Transmitir</h2>
          <button className="icon-btn" onClick={onClose} title="Cerrar">
            ✕
          </button>
        </header>

        <div className="modal-body">
          <div className={`air-card ${live ? 'is-live' : ''}`}>
            <div className="air-state">
              <span className="air-dot" />
              <strong>{live ? 'EN EL AIRE' : retrying ? 'RECONECTANDO' : 'FUERA DEL AIRE'}</strong>
            </div>
            <div className="air-meta">
              <span className="mono">{clock(engine.streamElapsed())}</span>
              <span className="hint">
                {live
                  ? `${destination || 'destino activo'} · ${engine.streamBitrateKbps()} kbps`
                  : retrying
                    ? 'se reintenta solo al recuperar el enlace'
                    : 'listo para conectar'}
              </span>
            </div>
          </div>

          {!live && engine.lastCutReason && (
            <p className="hint warn">
              Por qué se cortó: <span className="mono">{engine.lastCutReason}</span>
            </p>
          )}

          {!probe ? (
            <p className="hint">Comprobando ffmpeg…</p>
          ) : !probe.available ? (
            <p className="hint warn">
              ffmpeg no está disponible: sin él no se puede transmitir por RTMP. Revisa Ajustes → Diagnóstico.
            </p>
          ) : null}

          <div className="preset-row">
            {PRESETS.map((preset) => (
              <button
                key={preset.label}
                className="btn btn-small btn-ghost"
                disabled={live}
                onClick={() => setStream({ url: preset.url })}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <label className="field">
            <span>Servidor RTMP o SRT</span>
            <input
              type="text"
              placeholder="rtmp://servidor/app · srt://host:9000"
              value={state.stream.url}
              disabled={live}
              onChange={(event) => setStream({ url: event.target.value })}
            />
          </label>
          <label className="field">
            <span>Clave de transmisión</span>
            <input
              type="password"
              placeholder="clave del canal"
              value={state.stream.key}
              disabled={live}
              onChange={(event) => setStream({ key: event.target.value })}
            />
          </label>

          <p className="hint">
            Para SRT pegá la dirección completa con su <span className="mono">streamid</span> y dejá la clave vacía: ese
            destino viaja en MPEG-TS, no en FLV.
          </p>

          <div className="broadcast-summary">
            <div>
              <span className="micro-label">Salida</span>
              <strong className="mono">
                {state.output.width}×{state.output.height} · {state.output.fps} fps · {state.output.bitrateKbps} kbps
              </strong>
            </div>
            <button className="btn btn-small btn-ghost" onClick={onOpenSettings}>
              Cambiar salida
            </button>
          </div>

          {error && <p className="hint warn">{error}</p>}

          <div className="row-actions">
            {live ? (
              <button className="btn btn-danger" onClick={stop} disabled={busy}>
                Cortar transmisión
              </button>
            ) : retrying ? (
              <button
                className="btn btn-danger"
                onClick={() => {
                  engine.cancelStreamRetry();
                  addLog('warn', 'Reconexión cancelada por el operador');
                  onClose();
                }}
              >
                Cancelar reconexión
              </button>
            ) : (
              <button
                className="btn btn-primary"
                onClick={start}
                disabled={busy || !state.stream.url.trim() || !probe?.available}
              >
                Iniciar transmisión
              </button>
            )}
            <button className="btn btn-ghost" onClick={onClose}>
              Cerrar
            </button>
          </div>
          <p className="hint">
            La grabación local es independiente: puedes grabar sin transmitir y transmitir sin grabar.
          </p>
        </div>
      </div>
    </div>
  );
}
