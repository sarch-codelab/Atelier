import { useEffect, useState } from 'react';

import { isAlto, nivelTag } from '../engine/metering';
import { engine } from '../engine/engine';
import { setOutput, updateSource } from '../state/store';
import { useStore } from '../state/useStore';

/**
 * Medidor de nivel.
 *
 * ## Qué significa cada marca (y qué no)
 *
 * El nivel que llega acá es el **pico instantáneo del dominio temporal**, en
 * escala 0–1: `peak = max|sample|`. Es una medida relativa y **sin calibrar**,
 * no dBFS. Por eso las marcas dicen lo que son:
 *
 *  - `ALTO` (por encima del 70 % de la escala): el canal está entregando mucha
 *    señal **para esta escala**. Es una advertencia de mezcla, no de calidad.
 *  - `CLIP` (por encima del 92 %): **no** es saturación: nada en la cadena
 *    recorta. Es solo el borde de la escala visual. Antes decía `CLIP`, y eso
 *    era engañoso: un operador podía creer que el audio se estaba distorsionando
 *    cuando no ocurría nada.
 *
 * El medidor se toma **después del fader** (el nodo `AnalyserNode` va después
 * del `GainNode`), así que refleja lo que sale hacia el master: bajar el fader
 * lo baja. Pero como `getByteTimeDomainData` cuantiza a 8 bits y el pico **no
 * se suaviza con el tiempo**, un corte breve puede no verse en un cuadro de
 * 110 ms: **la ausencia de marca no garantiza ausencia de pico**.
 *
 * ## `SAT`: sospecha de recorte, no prueba
 *
 * `SAT` se muestra cuando el master entregó **una muestra con magnitud 1.0**.
 * Eso no puede ser otra cosa que recorte en ese instante: el valor no
 * representa nada mayor. Pero conviene ser exacto con lo que **no** dice:
 *
 *  - mira una ventana de tiempo; un pico entre dos ventanas no se ve, así que
 *    **la ausencia de `SAT` no descarta saturación**;
 *  - no dice **cuándo** ocurrió: el latch se queda encendido hasta que el
 *    operador lo limpia, y a partir de ahí es un «hubo», no un «hay»;
 *  - no dice **dónde**: el detector está en el master, después del limitador;
 *    si se enciende, el recorte está en la suma, no se puede atribuir a un
 *    canal.
 *
 * Por eso la etiqueta se presenta como aviso y no como certificado. Un medidor
 * que promete exactitud que no tiene se termina ignorando.
 */
function Meter({ level, saturated, onClear }: { level: number; saturated: boolean; onClear?: () => void }) {
  const percent = Math.min(100, Math.round(level * 140));
  const alto = isAlto(percent);
  const tag = nivelTag(percent);
  return (
    <span className="meter-wrap">
      <span
        className="meter"
        role="meter"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`Nivel ${percent}%${alto ? ', alto' : ''}${saturated ? ', saturación' : ''}`}
      >
        {/* El color de la barra sigue al nivel **actual**. El aviso SAT es un
            latch aparte: si pintara la barra de rojo con un nivel bajo, el
            medidor mentiría al revés. */}
        <span className={`meter-fill ${alto ? 'is-alto' : ''}`} style={{ width: `${percent}%` }} />
      </span>
      {tag && <em className="meter-tag is-alto">{tag}</em>}
      {saturated && (
        <button
          type="button"
          className="meter-tag is-sat"
          onClick={onClear}
          title="El master entregó una muestra al límite en algún momento. Es un aviso, no una medición: no dice cuándo ni en qué canal. Click para limpiar."
        >
          SAT
        </button>
      )}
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
                {/* Los canales no demuestran saturación por sí solos: su
                    analizador es de bytes y el recorte ocurre en el master. */}
                <Meter level={level} saturated={false} />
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
          {/* Solo el master demuestra saturación: es el punto donde la muestra
              sale hacia grabación y emisión. */}
          <Meter
            level={engine.getMasterMeter()}
            saturated={engine.hasMasterSaturated()}
            onClear={() => engine.clearMasterSaturation()}
          />
        </div>
      </div>

      <p className="hint">
        <strong>ALTO</strong> es una advertencia de mezcla (mucha señal en una escala que no está calibrada en
        dBFS). <strong>SAT</strong> avisa de un recorte <em>probable</em>: vio una muestra al límite en el master.
        No dice cuándo ni en qué canal, y no verlo no descarta un pico entre ventanas. Queda encendido hasta que
        lo limpies, para que un pico breve no se pierda de vista.
      </p>
    </div>
  );
}
