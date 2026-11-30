import { useEffect, useState } from 'react';
import { engine } from '../engine/engine';
import { useLogs, useStore } from '../state/useStore';
import type { EncoderProbe, SystemInfo, SystemStats } from '../types';

export function StatusBar() {
  const state = useStore();
  const logs = useLogs();
  const [probe, setProbe] = useState<EncoderProbe | null>(null);
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [stats, setStats] = useState<SystemStats | null>(null);

  useEffect(() => {
    if (!window.atelier) return;
    window.atelier.encoder.probe().then(setProbe).catch(() => setProbe(null));
    window.atelier.system.info().then(setInfo).catch(() => setInfo(null));
    const timer = window.setInterval(() => {
      window.atelier.system.stats().then(setStats).catch(() => setStats(null));
    }, 2000);
    window.atelier.system.stats().then(setStats).catch(() => setStats(null));
    return () => window.clearInterval(timer);
  }, []);

  const last = logs[0];

  return (
    <footer className="statusbar">
      <div className={`status-item ${last ? `log-${last.kind}` : ''}`}>
        {last ? last.text : 'Listo. Todo se guarda automáticamente.'}
      </div>
      <div className="status-item mono">{engine.fps} fps</div>
      <div className="status-item mono">
        {state.output.width}×{state.output.height}
      </div>
      {(engine.recording || engine.streaming) && engine.dropped > 0 && (
        <div className="status-item mono log-warn">drops {engine.dropped}</div>
      )}
      {engine.streaming && <div className="status-item mono">{engine.streamBitrateKbps()} kbps</div>}
      {engine.isStreamRetrying() && <div className="status-item log-warn">reconectando…</div>}
      {state.phone.status === 'running' && state.phone.links.length > 0 && (
        <div className={`status-item log-${state.phone.links.some((link) => link.state === 'conectado') ? 'ok' : 'warn'}`}>
          Phone {' '}
          {state.phone.links.some((link) => link.state === 'conectado')
            ? 'conectado'
            : state.phone.links[0]
              ? state.phone.links[0].state
              : 'sin teléfonos'}
        </div>
      )}
      {stats && (
        <>
          <div className="status-item mono">CPU {stats.cpuPercent.toFixed(0)}%</div>
          <div className="status-item mono">RAM {stats.appMemMB} MB</div>
        </>
      )}
      {info && <div className="status-item mono">{info.cpuCount} núcleos</div>}
      <div className={`status-item ${probe?.available ? 'log-ok' : 'log-warn'}`}>
        ffmpeg {probe ? (probe.available ? 'listo' : 'no encontrado') : '…'}
      </div>
    </footer>
  );
}
