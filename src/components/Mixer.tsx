import { useEffect, useState } from 'react';
import { engine } from '../engine/engine';
import { setOutput, updateSource } from '../state/store';
import { useStore } from '../state/useStore';

function Meter({ level }: { level: number }) {
  const percent = Math.min(100, Math.round(level * 140));
  return (
    <div className="meter">
      <div className={`meter-fill ${percent > 92 ? 'is-clip' : percent > 70 ? 'is-hot' : ''}`} style={{ width: `${percent}%` }} />
    </div>
  );
}

const AUDIO_KINDS = ['camera', 'display', 'media', 'audio', 'playlist', 'stream', 'phone'];

export function Mixer() {
  const state = useStore();
  const [, setPulse] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => setPulse((value) => value + 1), 110);
    return () => window.clearInterval(timer);
  }, []);

  const scene = state.scenes.find((item) => item.id === state.activeSceneId);
  const sources = (scene?.sources || []).filter((source) => AUDIO_KINDS.includes(source.kind));

  return (
    <div className="mixer">
      <div className="section-head">
        <h3>Mezclador de audio</h3>
        <label className="switch small">
          <input
            type="checkbox"
            checked={state.output.monitorAudio}
            onChange={(event) => setOutput({ monitorAudio: event.target.checked })}
          />
          <span>Monitoreo</span>
        </label>
      </div>

      {sources.length === 0 && (
        <p className="empty">No hay fuentes con audio en esta escena. Agrega una cámara, un video o un archivo de audio.</p>
      )}

      {scene &&
        sources.map((source) => {
          const level = source.muted ? 0 : engine.meter(source.id);
          return (
            <div className="channel" key={source.id}>
              <div className="channel-head">
                <span className="channel-name" title={source.name}>
                  {source.name}
                </span>
                <button
                  className={`mini-toggle ${source.muted ? '' : 'on'}`}
                  onClick={() => updateSource(scene.id, source.id, { muted: !source.muted })}
                  title={source.muted ? 'Activar' : 'Silenciar'}
                >
                  ♪
                </button>
              </div>
              <div className="fader-row">
                <input
                  className="slider"
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={source.volume}
                  onChange={(event) => updateSource(scene.id, source.id, { volume: Number(event.target.value) })}
                />
                <span className="mono">{Math.round(source.volume * 100)}</span>
                <Meter level={level} />
              </div>
            </div>
          );
        })}

      <div className="channel master">
        <div className="channel-head">
          <span className="channel-name">MASTER · salida</span>
          <span className="mono">{Math.round(engine.getMasterMeter() * 100)}</span>
        </div>
        <div className="fader-row">
          <Meter level={engine.getMasterMeter()} />
        </div>
      </div>

      <p className="hint">
        El master alimenta la grabación y la transmisión. El monitoreo solo afecta a tus parlantes.
      </p>
    </div>
  );
}
