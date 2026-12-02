import { useEffect, useState, type CSSProperties } from 'react';

import { isAlto } from '../engine/metering';
import { engine } from '../engine/engine';
import { setOutput, updateSource } from '../state/store';
import { useStore } from '../state/useStore';

/**
 * Escala visual del medidor.
 *
 * El nivel que entrega el motor es el **pico del dominio temporal en 0–1**, sin
 * calibrar en dBFS. Se dibuja con el mismo factor 1,4 que el resto de la app
 * para que el borde de la escala quede en el mismo lugar que antes: cambiar la
 * escala visual sin cambiar la medida sería mentir con otro número.
 */
const SCALE = 140;

function scale(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value * SCALE)));
}

/** Un fader en dB, que es como lo lee un operador de consola. 1 es 0 dB. */
function toDb(gain: number): string {
  if (gain <= 0.0005) return '−∞';
  const db = 20 * Math.log10(gain);
  return `${db < 0 ? '−' : '+'}${Math.abs(db).toFixed(1)}`;
}

/**
 * Medidor segmentado con retención de pico.
 *
 * La barra sigue el nivel **actual**; la marca vertical es el pico retenido y
 * baja despacio. Son dos cosas distintas a propósito: la barra dice «ahora» y
 * la marca dice «llegó hasta acá». Un medidor que mezclara ambas no serviría
 * para ninguna de las dos.
 */
function LedMeter({ level, peak, label }: { level: number; peak: number; label: string }) {
  const value = scale(level);
  const hold = scale(peak);
  const alto = isAlto(value);
  return (
    <span
      className={`led-meter ${alto ? 'is-alto' : ''}`}
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      aria-label={`${label}: ${value}%${alto ? ', alto' : ''}`}
    >
      <span className="led-fill" style={{ clipPath: `inset(0 ${100 - value}% 0 0)` }} />
      {hold > 2 && <span className="led-peak" style={{ left: `calc(${hold}% - 1px)` }} />}
    </span>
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
  const soloed = sources.filter((source) => source.solo);
  const soloActive = soloed.length > 0;

  return (
    <div className="mixer">
      <div className="section-head">
        <h3>
          Mezclador de audio <span className="head-count">{sources.length}</span>
        </h3>
        <label className="switch small">
          <input
            type="checkbox"
            checked={state.output.monitorAudio}
            onChange={(event) => setOutput({ monitorAudio: event.target.checked })}
          />
          <span>Monitoreo</span>
        </label>
      </div>

      {soloActive && scene && (
        <p className="mix-note">
          <strong>SOLO</strong>
          <span>
            {soloed.length === 1 ? `«${soloed[0].name}»` : `${soloed.length} canales`} al master; el resto queda fuera
            de la mezcla sin cambiar su mute.
          </span>
          <button
            type="button"
            className="link-btn"
            onClick={() => sources.forEach((source) => source.solo && updateSource(scene.id, source.id, { solo: false }))}
          >
            Quitar solo
          </button>
        </p>
      )}

      {sources.length === 0 && (
        <p className="empty">No hay fuentes con audio en esta escena. Agrega una cámara, un video o un archivo de audio.</p>
      )}

      {scene &&
        sources.map((source, index) => {
          const silencedBySolo = soloActive && !source.solo;
          const silent = source.muted || silencedBySolo;
          return (
            <div
              key={source.id}
              className={`channel ${silent ? 'is-dim' : ''} ${source.muted ? 'is-muted' : ''}`}
            >
              <div className="channel-head">
                <span className="channel-index">{String(index + 1).padStart(2, '0')}</span>
                <span className="channel-name" title={source.name}>
                  {source.name}
                </span>
                <span className="chan-buttons">
                  <button
                    type="button"
                    className={`chan-btn chan-mute ${source.muted ? 'is-on' : ''}`}
                    aria-pressed={source.muted}
                    title={source.muted ? 'Reactivar canal (M)' : 'Silenciar canal (M)'}
                    onClick={() => updateSource(scene.id, source.id, { muted: !source.muted })}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    className={`chan-btn chan-solo ${source.solo ? 'is-on' : ''}`}
                    aria-pressed={source.solo}
                    title={
                      source.solo
                        ? 'Quitar el solo (S)'
                        : 'Escuchar solo este canal (S): el resto queda fuera de la mezcla mientras esté activo'
                    }
                    onClick={() => updateSource(scene.id, source.id, { solo: !source.solo })}
                  >
                    S
                  </button>
                </span>
              </div>
              <div className="fader-row">
                <input
                  className="fader"
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={source.volume}
                  aria-label={`Volumen de ${source.name}`}
                  style={{ '--fill': `${Math.round(source.volume * 100)}%` } as CSSProperties}
                  onChange={(event) => updateSource(scene.id, source.id, { volume: Number(event.target.value) })}
                />
                <span className="fader-db mono">{toDb(source.volume)}</span>
                {/* El medidor se lee después del fader: si el canal está en mute
                    o fuera por solo, la ganancia es cero y el medidor muestra
                    cero. Taparlo con un número viejo sería inventar señal. */}
                <LedMeter
                  level={silent ? 0 : engine.meter(source.id)}
                  peak={silent ? 0 : engine.meterPeak(source.id)}
                  label={`Nivel de ${source.name}`}
                />
              </div>
            </div>
          );
        })}

      <div className="channel master">
        <div className="channel-head">
          <span className="channel-index">Σ</span>
          <span className="channel-name">MASTER · salida</span>
          {engine.hasMasterSaturated() && (
            <button
              type="button"
              className="meter-tag is-sat"
              onClick={() => engine.clearMasterSaturation()}
              title="El master entregó una muestra al límite en algún momento. Es un aviso, no una medición: no dice cuándo ni en qué canal. Click para limpiar."
            >
              SAT
            </button>
          )}
        </div>
        <div className="fader-row">
          <input
            className="fader"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={state.output.masterVolume ?? 1}
            aria-label="Volumen de la salida"
            style={{ '--fill': `${Math.round((state.output.masterVolume ?? 1) * 100)}%` } as CSSProperties}
            onChange={(event) => setOutput({ masterVolume: Number(event.target.value) })}
          />
          <span className="fader-db mono">{toDb(state.output.masterVolume ?? 1)}</span>
          <LedMeter level={engine.getMasterMeter()} peak={0} label="Nivel de salida" />
        </div>
      </div>

      <p className="hint">
        El medidor de cada canal se toma <strong>después del fader</strong> y retiene el pico unos instantes: baja el
        fader y el nivel baja. <strong>M</strong> silencia y queda guardado; <strong>S</strong> aísla un canal sin
        tocar el mute de los demás. <strong>ALTO</strong> avisa de mucha señal en una escala que no está calibrada en
        dBFS, y <strong>SAT</strong> —solo en el master— de un recorte real: vio una muestra al límite, no dice cuándo
        ni en qué canal.
      </p>
    </div>
  );
}
