import { useState } from 'react';
import mark from '../assets/atelier-mark.png';
import { engine } from '../engine/engine';
import { clock } from '../engine/media';
import { useStore } from '../state/useStore';
import { addLog, applyProfile, PROFILES } from '../state/store';
import type { OutputSettings } from '../types';

export function TopBar({ onSettings, onBroadcast }: { onSettings: () => void; onBroadcast: () => void }) {
  const state = useStore();
  const [busy, setBusy] = useState(false);
  const live = engine.recording || engine.streaming;

  const toggleRecord = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (engine.recording) {
        const result = await engine.stopRecording();
        if (!result.ok && result.error) addLog('error', result.error);
      } else {
        const result = await engine.startRecording();
        if (!result.ok && result.error && result.error !== 'cancelado') addLog('error', result.error);
      }
    } finally {
      setBusy(false);
    }
  };

  const changeProfile = (value: string) => {
    if (live) {
      addLog('warn', 'Detén la grabación y la transmisión antes de cambiar el perfil');
      return;
    }
    applyProfile(value as OutputSettings['profile']);
  };

  return (
    <header className="topbar">
      <div className="brand">
        <img className="brand-logo" src={mark} alt="" draggable={false} />
        <div className="brand-text">
          <strong>ATELIER</strong>
          <span>Suite de emisión</span>
        </div>
      </div>

      <div className="topbar-group">
        <span className="micro-label">Perfil</span>
        <select
          className="select"
          value={state.output.profile}
          onChange={(event) => changeProfile(event.target.value)}
          disabled={live}
          title="Perfil de rendimiento de la salida"
        >
          {(Object.keys(PROFILES) as OutputSettings['profile'][]).map((key) => (
            <option key={key} value={key}>
              {PROFILES[key].label} · {PROFILES[key].width}x{PROFILES[key].height}
            </option>
          ))}
        </select>
      </div>

      <div className="topbar-status">
        <button
          className={`status-pill ${engine.streaming ? 'is-live' : ''}`}
          onClick={onBroadcast}
          title="Abrir control de transmisión"
        >
          <span className="dot" />
          {engine.streaming ? 'EN EL AIRE' : 'FUERA DEL AIRE'}
        </button>
        <div className="timecode" title="Tiempo de grabación y de transmisión">
          <span className={`tc-item ${engine.recording ? 'is-rec' : ''}`}>
            <span className="tc-label">REC</span>
            <strong>{clock(engine.recordElapsed())}</strong>
          </span>
          <span className="tc-sep" />
          <span className={`tc-item ${engine.streaming ? 'is-live' : ''}`}>
            <span className="tc-label">LIVE</span>
            <strong>{clock(engine.streamElapsed())}</strong>
          </span>
        </div>
      </div>

      <div className="topbar-actions">
        <button className={`btn ${engine.recording ? 'btn-rec-active' : ''}`} onClick={toggleRecord} disabled={busy}>
          <span className={`rec-dot ${engine.recording ? 'on' : ''}`} />
          {engine.recording ? 'Detener grabación' : 'Grabar'}
        </button>
        <button
          className={`btn btn-primary ${engine.streaming ? 'btn-live-active' : ''}`}
          onClick={onBroadcast}
          disabled={busy}
        >
          {engine.streaming ? 'Transmitiendo' : 'Transmitir'}
        </button>
        <button className="btn btn-ghost" onClick={onSettings} title="Ajustes de producción">
          Ajustes
        </button>
      </div>
    </header>
  );
}
