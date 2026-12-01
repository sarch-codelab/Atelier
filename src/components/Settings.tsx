import { useEffect, useState } from 'react';
import { engine } from '../engine/engine';
import { PROFILES, applyProfile, resetProject, setOutput, setPhoneLinks, setPhonePairing, setPhoneStatus } from '../state/store';
import { useStore } from '../state/useStore';
import type { EncoderProbe, OutputSettings, PhoneInfo, RemoteInfo, SystemInfo } from '../types';
import { PhonePanel } from './PhonePanel';

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const state = useStore();
  const [probe, setProbe] = useState<EncoderProbe | null>(null);
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [remote, setRemote] = useState<RemoteInfo | null>(null);
  const [phone, setPhone] = useState<PhoneInfo | null>(null);
  const live = engine.recording || engine.streaming;

  useEffect(() => {
    if (!window.atelier) return;
    window.atelier.encoder.probe().then(setProbe).catch(() => setProbe(null));
    window.atelier.system.info().then(setInfo).catch(() => setInfo(null));
    window.atelier.remote
      ?.info()
      .then(setRemote)
      .catch(() => setRemote(null));
    window.atelier.phone
      ?.status()
      .then((info) => {
        setPhone(info);
        setPhoneStatus({
          status: info.running ? 'running' : info.phase === 'error' ? 'error' : 'off',
          enabled: info.enabled,
          port: info.port,
          secure: info.secure,
          signalUrl: info.signalUrl,
          localUrls: info.localUrls,
          publicSignalUrl: info.publicSignalUrl,
          appUrl: info.appUrl,
          turn: info.turn,
          warnings: info.warnings,
          links: info.links,
        });
      })
      .catch(() => setPhone(null));
  }, []);

  useEffect(() => {
    if (state.phone.status !== 'running') return;
    const timer = window.setInterval(() => {
      void window.atelier.phone
        ?.status()
        .then((info) => {
          setPhone(info);
          setPhoneLinks(info.links);
        })
        .catch(() => {});
    }, 1500);
    return () => window.clearInterval(timer);
  }, [state.phone.status]);

  const toggleRemote = async () => {
    if (!window.atelier?.remote) return;
    if (remote?.running) {
      await window.atelier.remote.stop();
      setRemote(await window.atelier.remote.info());
      return;
    }
    const started = await window.atelier.remote.start();
    setRemote(started);
  };

  const changeOutput = (patch: Partial<OutputSettings>) => {
    if (live) return;
    setOutput(patch);
  };

  return (
    <div className="modal-backdrop" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal wide">
        <header className="modal-head">
          <h2>Ajustes de producción</h2>
          <button className="icon-btn" onClick={onClose} title="Cerrar">
            ✕
          </button>
        </header>

        <div className="modal-body">
          <section>
            <h3>Perfil de salida</h3>
            <p className="hint">
              El perfil define resolución, cadencia y bitrate. En equipos antiguos usa <strong>Legado</strong>: el motor
              compone a 480p y el consumo cae drásticamente.
            </p>
            <div className="profile-grid">
              {(Object.keys(PROFILES) as OutputSettings['profile'][]).map((key) => (
                <button
                  key={key}
                  className={`profile-card ${state.output.profile === key ? 'is-active' : ''}`}
                  onClick={() => !live && applyProfile(key)}
                  disabled={live}
                >
                  <strong>{PROFILES[key].label}</strong>
                  <span>
                    {PROFILES[key].width}×{PROFILES[key].height} · {PROFILES[key].fps} fps
                  </span>
                  <em>{PROFILES[key].detail}</em>
                </button>
              ))}
            </div>
            {live && <p className="hint warn">Detén la grabación/transmisión para modificar la salida.</p>}
            <div className="field-grid">
              <label className="field">
                <span>Ancho</span>
                <input
                  type="number"
                  min={320}
                  max={3840}
                  step={2}
                  value={state.output.width}
                  disabled={live}
                  onChange={(event) => changeOutput({ width: Math.max(320, Number(event.target.value)), profile: 'standard' })}
                />
              </label>
              <label className="field">
                <span>Alto</span>
                <input
                  type="number"
                  min={240}
                  max={2160}
                  step={2}
                  value={state.output.height}
                  disabled={live}
                  onChange={(event) => changeOutput({ height: Math.max(240, Number(event.target.value)), profile: 'standard' })}
                />
              </label>
              <label className="field">
                <span>FPS</span>
                <select
                  value={state.output.fps}
                  disabled={live}
                  onChange={(event) => changeOutput({ fps: Number(event.target.value) })}
                >
                  {[15, 20, 24, 25, 30].map((fps) => (
                    <option key={fps} value={fps}>
                      {fps} fps
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>Bitrate · {state.output.bitrateKbps} kbps</span>
                <input
                  className="slider"
                  type="range"
                  min={400}
                  max={9000}
                  step={100}
                  value={state.output.bitrateKbps}
                  disabled={live}
                  onChange={(event) => changeOutput({ bitrateKbps: Number(event.target.value) })}
                />
              </label>
            </div>
            <label className="switch">
              <input
                type="checkbox"
                checked={state.output.monitorAudio}
                onChange={(event) => setOutput({ monitorAudio: event.target.checked })}
              />
              <span>Monitorear audio por parlantes</span>
            </label>
            <label className="switch">
              <input
                type="checkbox"
                checked={state.output.showMultiview}
                onChange={(event) => setOutput({ showMultiview: event.target.checked })}
              />
              <span>Mostrar multivista</span>
            </label>
            <label className="switch">
              <input
                type="checkbox"
                checked={state.output.limiter}
                onChange={(event) => setOutput({ limiter: event.target.checked })}
              />
              <span>Limitador de picos en el master</span>
            </label>
            <label className="switch">
              <input
                type="checkbox"
                checked={state.output.normalizeAudio}
                onChange={(event) => setOutput({ normalizeAudio: event.target.checked })}
              />
              <span>Nivelar el volumen automáticamente</span>
            </label>
          </section>

          <section>
            <h3>Transmisión</h3>
            <p className="hint">
              La emisión tiene su propia ventana: el botón <strong>Transmitir</strong> de la barra superior. Aquí solo se
              define cómo se compone la señal (resolución, cadencia, bitrate y monitoreo de audio).
            </p>
          </section>

          <section>
            <h3>Codificación</h3>
            <p className="hint">
              ffmpeg detectado:{' '}
              <strong>{probe ? probe.encoders.join(', ') || 'sin encoders' : 'comprobando…'}</strong>. Cuando la señal se
              recodifica se usa el encoder elegido; si no está disponible, se usa libx264.
            </p>
            <label className="field">
              <span>Encoder de video</span>
              <select
                value={state.output.videoEncoder}
                disabled={live}
                onChange={(event) => setOutput({ videoEncoder: event.target.value as OutputSettings['videoEncoder'] })}
              >
                <option value="auto">Automático (mejor disponible)</option>
                <option value="x264">CPU · libx264</option>
                <option value="nvenc" disabled={!probe?.encoders.includes('h264_nvenc')}>
                  NVIDIA NVENC
                </option>
                <option value="qsv" disabled={!probe?.encoders.includes('h264_qsv')}>
                  Intel Quick Sync
                </option>
                <option value="amf" disabled={!probe?.encoders.includes('h264_amf')}>
                  AMD AMF
                </option>
              </select>
            </label>
            <label className="switch">
              <input
                type="checkbox"
                checked={state.output.forceTranscode}
                disabled={live}
                onChange={(event) => setOutput({ forceTranscode: event.target.checked })}
              />
              <span>Recodificar siempre (bitrate constante, más CPU/GPU)</span>
            </label>
          </section>

          <section>
            <h3>Atelier Field</h3>
            <PhonePanel />
          </section>

          <section>
            <h3>Control remoto</h3>
            <p className="hint">
              Grabá y cambiá de escena desde el celular en la misma red Wi-Fi. La app sirve su propia página de control:
              no necesita cuenta, nube ni internet.
            </p>
            <label className="switch">
              <input type="checkbox" checked={!!remote?.running} onChange={toggleRemote} />
              <span>Permitir control remoto en la red local</span>
            </label>
            {remote?.running && remote.url ? (
              <>
                <code className="diag-path">{remote.url}</code>
                <div className="row-actions">
                  <button
                    className="btn btn-small"
                    onClick={() => {
                      if (remote.url) void navigator.clipboard.writeText(remote.url);
                    }}
                  >
                    Copiar dirección
                  </button>
                  <button className="btn btn-small" onClick={() => setRemote(null)}>
                    Ocultar
                  </button>
                </div>
                <p className="hint">
                  Abrí esa dirección en el celular, con la PC y el teléfono en la misma red. Si Windows pregunta por el
                  firewall, permitir en redes privadas. La dirección cambia al reiniciar la app: volvé a activarlo.
                </p>
              </>
            ) : (
              <p className="hint">
                Al activarlo aparece una dirección con token para tu teléfono. Una página web externa (por ejemplo un sitio
                HTTPS) no puede conectarse a este servidor local por HTTP: usá la dirección que muestra la app.
              </p>
            )}
            {remote?.error && <p className="hint warn">{remote.error}</p>}
          </section>

          <section>
            <h3>Diagnóstico</h3>
            <div className="diag">
              <div className="diag-row">
                <span>ffmpeg</span>
                <strong className={probe?.available ? 'ok' : 'bad'}>
                  {probe ? (probe.available ? 'disponible' : 'no encontrado') : 'comprobando…'}
                </strong>
              </div>
              {probe?.version && <code className="diag-path">{probe.version}</code>}
              {probe && !probe.available && (
                <p className="hint warn">
                  Instala ffmpeg o coloca el ejecutable en el PATH. Sin ffmpeg puedes grabar en WebM, pero no transmitir
                  RTMP.
                </p>
              )}
              {info && (
                <>
                  <div className="diag-row">
                    <span>Equipo</span>
                    <strong>
                      {info.cpuModel} · {info.cpuCount} núcleos · {info.memGB} GB RAM
                    </strong>
                  </div>
                  <div className="diag-row">
                    <span>Electron</span>
                    <strong>
                      {info.electron} · Chromium {info.chrome}
                    </strong>
                  </div>
                  <div className="diag-row">
                    <span>Grabaciones</span>
                    <button className="link" onClick={() => window.atelier.file.reveal(info.recordingsDir)}>
                      abrir carpeta
                    </button>
                  </div>
                  <div className="diag-row">
                    <span>Registro de emisión</span>
                    <button className="link" onClick={() => window.atelier.file.reveal(info.asrunPath)}>
                      abrir CSV del día
                    </button>
                  </div>
                  <code className="diag-path">{info.configPath}</code>
                </>
              )}
            </div>
          </section>

          <section>
            <h3>Proyecto</h3>
            <div className="row-actions">
              <button
                className="btn btn-danger"
                onClick={() => {
                  if (window.confirm('¿Restablecer escenas, fuentes y ajustes a los valores de fábrica?')) {
                    resetProject();
                    onClose();
                  }
                }}
              >
                Restablecer proyecto
              </button>
            </div>
            <p className="hint">ATELIER guarda la configuración automáticamente en el equipo. No requiere cuenta ni nube.</p>
            <p className="hint">
              Atajos: <strong>C</strong> corte · <strong>T</strong> transición · <strong>A</strong> tanda publicitaria ·{' '}
              <strong>R</strong> grabar · <strong>1–9</strong> escenas.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
