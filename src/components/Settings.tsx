import { useEffect, useState } from 'react';
import { engine } from '../engine/engine';
import {
  PROFILES,
  applyProfile,
  getState,
  initState,
  resetProject,
  setOutput,
  setPhoneLinks,
  setPhonePairing,
  setPhoneStatus,
} from '../state/store';
import { useStore } from '../state/useStore';
import type { AccountStatus, EncoderProbe, OutputSettings, PhoneInfo, RemoteInfo, SystemInfo } from '../types';
import { forgetEnteredSession } from './LoginGate';
import { PhonePanel } from './PhonePanel';

type SettingsTab = 'salida' | 'encoding' | 'field' | 'remote' | 'diag' | 'project';

const NAV: { id: SettingsTab; label: string; detail: string; icon: string }[] = [
  { id: 'salida', label: 'Salida', detail: 'Perfil, tamaño y audio', icon: '◫' },
  { id: 'encoding', label: 'Codificación', detail: 'Encoder de video', icon: '⚙' },
  { id: 'field', label: 'Atelier Field', detail: 'Teléfonos en vivo', icon: '☎' },
  { id: 'remote', label: 'Control remoto', detail: 'Red local', icon: '⇄' },
  { id: 'diag', label: 'Diagnóstico', detail: 'ffmpeg y sistema', icon: '◎' },
  { id: 'project', label: 'Proyecto', detail: 'Datos y atajos', icon: '⌂' },
];

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const state = useStore();
  const [tab, setTab] = useState<SettingsTab>('salida');
  const [probe, setProbe] = useState<EncoderProbe | null>(null);
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [remote, setRemote] = useState<RemoteInfo | null>(null);
  const [phone, setPhone] = useState<PhoneInfo | null>(null);
  const [autoStart, setAutoStart] = useState(true);
  const [fileMsg, setFileMsg] = useState<string | null>(null);
  const [account, setAccount] = useState<AccountStatus | null>(null);
  const [accountIssuer, setAccountIssuer] = useState('');
  const [accountClient, setAccountClient] = useState('');
  const [accountMsg, setAccountMsg] = useState<string | null>(null);
  const live = engine.recording || engine.streaming;

  useEffect(() => {
    if (!window.atelier) return;
    window.atelier.encoder.probe().then(setProbe).catch(() => setProbe(null));
    window.atelier.system.info().then(setInfo).catch(() => setInfo(null));
    window.atelier.account
      ?.status()
      .then((next) => {
        setAccount(next);
        setAccountIssuer(next.issuer || '');
        setAccountClient(next.clientId || '');
      })
      .catch(() => setAccount(null));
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
    window.atelier.phone
      ?.config()
      .then(({ config }) => setAutoStart(config.autoStart !== false))
      .catch(() => {});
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

  const toggleAutoStart = async () => {
    const next = !autoStart;
    setAutoStart(next);
    const result = await window.atelier.phone?.setConfig({ autoStart: next });
    if (!result?.ok) setAutoStart(!next);
  };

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

  /*
   * Copia de proyecto: un archivo con escenas, fuentes, parrilla y ajustes.
   * El guardado automático de la app queda igual; esto sirve para llevar la
   * misma producción a otra PC o volver a una versión anterior.
   */
  const saveProjectCopy = async () => {
    if (!window.atelier?.project) return;
    const current = getState();
    const result = await window.atelier.project.save({
      scenes: current.scenes,
      activeSceneId: current.activeSceneId,
      previewSceneId: current.previewSceneId,
      studioMode: current.studioMode,
      output: current.output,
      stream: current.stream,
      rundown: current.rundown,
      ads: current.ads,
    });
    if (result.canceled) return;
    setFileMsg(result.ok ? `Guardado en ${result.path}` : `No se pudo guardar: ${result.error || 'error desconocido'}`);
  };

  const openProjectCopy = async () => {
    if (!window.atelier?.project) return;
    const result = await window.atelier.project.open();
    if (result.canceled) return;
    if (!result.ok || !result.data) {
      setFileMsg(`No se pudo abrir: ${result.error || 'error desconocido'}`);
      return;
    }
    if (!window.confirm('¿Abrir este proyecto? Reemplaza las escenas, la parrilla y los ajustes actuales.')) return;
    initState(result.data as Parameters<typeof initState>[0]);
    setFileMsg(`Proyecto abierto: ${result.path}`);
  };

  /*
   * Bloqueo: borra el ingreso recordado y recarga la ventana. La recarga es a
   * propósito: deja la mesa limpia y monta la pantalla de acceso, en vez de
   * dejar la app abierta detrás de un modal que ya se cerró.
   */
  const lockSession = async () => {
    if (!window.confirm('¿Cerrar la sesión de este equipo? La próxima vez se pide el acceso.')) return;
    // Primero la cuenta (borra los tokens guardados), después la marca local:
    // recargar antes de tiempo dejaría la sesión de InfiniHon viva.
    try {
      await window.atelier?.account?.logout?.();
    } catch {
      /* sin servicio de cuentas no hay nada más que cerrar */
    }
    forgetEnteredSession();
    onClose();
    window.location.reload();
  };

  /*
   * Acceso con InfiniHon: emisor y client_id ya vienen de fábrica; lo que se
   * guarda acá es el reemplazo que cargue el operador, porque una PC instalada
   * no tiene variables de entorno. Cambiarlos cierra la sesión abierta (los
   * tokens son de otro cliente).
   */
  const saveAccountConfig = async () => {
    if (!window.atelier?.account?.setConfig) return;
    const result = await window.atelier.account.setConfig({ issuer: accountIssuer, clientId: accountClient });
    if (result.status) {
      setAccount(result.status);
      setAccountIssuer(result.status.issuer || '');
      setAccountClient(result.status.clientId || '');
    }
    setAccountMsg(
      result.ok
        ? result.status?.configured
          ? 'Guardado. La pantalla de acceso ya ofrece Ingresar con InfiniHon.'
          : 'Guardado sin proveedor: se sigue usando el acceso de prueba.'
        : `No se pudo guardar: ${result.error || 'error desconocido'}`,
    );
  };

  const copyRedirect = async () => {
    const value = account?.redirectUri;
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setAccountMsg('Redirect copiado: registralo tal cual, sin barra final.');
    } catch {
      setAccountMsg('No se pudo copiar: seleccioná el texto a mano.');
    }
  };

  return (
    <div className="modal-backdrop" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal wide settings-modal">
        <header className="modal-head settings-head">
          <div>
            <h2>Ajustes de producción</h2>
            <span className="hint">Se guarda automáticamente en este equipo · sin cuenta ni nube</span>
          </div>
          <button className="icon-btn" onClick={onClose} title="Cerrar">
            ✕
          </button>
        </header>

        <div className="settings-shell">
          <nav className="settings-nav">
            {NAV.map((item) => (
              <button
                key={item.id}
                className={`settings-nav-item ${tab === item.id ? 'is-active' : ''}`}
                onClick={() => setTab(item.id)}
              >
                <span className="settings-nav-icon" aria-hidden="true">
                  {item.icon}
                </span>
                <span className="settings-nav-text">
                  <strong>{item.label}</strong>
                  <em>{item.detail}</em>
                </span>
              </button>
            ))}
          </nav>

          <div className="settings-body">
            {tab === 'salida' && (
              <>
                <div className="settings-title">
                  <h3>Perfil de salida</h3>
                  <p className="hint">
                    El perfil define resolución, cadencia y bitrate. En equipos antiguos usa <strong>Legado</strong>: el
                    motor compone a 480p y el consumo cae drásticamente.
                  </p>
                </div>

                {live && (
                  <div className="settings-banner">
                    <span aria-hidden="true">●</span>
                    Detén la grabación o la transmisión para modificar la salida.
                  </div>
                )}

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

                <div className="settings-card">
                  <h4>Cuadro y señal</h4>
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
                        onChange={(event) =>
                          changeOutput({ width: Math.max(320, Number(event.target.value)), profile: 'standard' })
                        }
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
                        onChange={(event) =>
                          changeOutput({ height: Math.max(240, Number(event.target.value)), profile: 'standard' })
                        }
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
                    <label className="field field-wide">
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
                </div>

                <div className="settings-card">
                  <h4>Audio y monitoreo</h4>
                  <div className="switch-list">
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
                  </div>
                </div>

                <div className="settings-card">
                  <h4>Interfaz</h4>
                  <div className="switch-list">
                    <label className="switch">
                      <input
                        type="checkbox"
                        checked={state.output.showMultiview}
                        onChange={(event) => setOutput({ showMultiview: event.target.checked })}
                      />
                      <span>Mostrar multivista bajo los monitores</span>
                    </label>
                  </div>
                </div>

                <p className="hint">
                  La emisión tiene su propia ventana: el botón <strong>Transmitir</strong> de la barra superior. Aquí solo
                  se define cómo se compone la señal (resolución, cadencia, bitrate y monitoreo de audio).
                </p>
              </>
            )}

            {tab === 'encoding' && (
              <>
                <div className="settings-title">
                  <h3>Codificación</h3>
                  <p className="hint">
                    Cuando la señal se recodifica se usa el encoder elegido; si no está disponible, se usa libx264.
                  </p>
                </div>

                <div className="settings-card">
                  <h4>Encoder de video</h4>
                  <label className="field">
                    <span>Motor</span>
                    <select
                      value={state.output.videoEncoder}
                      disabled={live}
                      onChange={(event) =>
                        setOutput({ videoEncoder: event.target.value as OutputSettings['videoEncoder'] })
                      }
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
                  <div className="switch-list">
                    <label className="switch">
                      <input
                        type="checkbox"
                        checked={state.output.forceTranscode}
                        disabled={live}
                        onChange={(event) => setOutput({ forceTranscode: event.target.checked })}
                      />
                      <span>Recodificar siempre (bitrate constante, más CPU/GPU)</span>
                    </label>
                  </div>
                </div>

                <div className="settings-card">
                  <h4>ffmpeg detectado</h4>
                  <div className="encoder-chips">
                    {!probe && <span className="encoder-chip">comprobando…</span>}
                    {probe && probe.encoders.length === 0 && <span className="encoder-chip">sin encoders</span>}
                    {probe?.encoders.map((name) => (
                      <span key={name} className="encoder-chip is-on">
                        {name}
                      </span>
                    ))}
                  </div>
                  <p className="hint">Un encoder deshabilitado en la lista no está presente en este equipo.</p>
                </div>
              </>
            )}

            {tab === 'field' && (
              <>
                <div className="settings-title">
                  <h3>Atelier Field</h3>
                  <p className="hint">Conectá celulares como cámaras en vivo por la red local o por el relay.</p>
                </div>
                <div className="settings-card">
                  <div className="switch-list">
                    <label className="switch">
                      <input type="checkbox" checked={autoStart} onChange={toggleAutoStart} />
                      <span>Arrancar Atelier Field y el control remoto con la cuenta</span>
                    </label>
                  </div>
                  <p className="hint">
                    Con la cuenta de InfiniHon abierta, se prenden solos al iniciar sesión y al abrir ATELIER. Si lo
                    apagás, los iniciás a mano desde acá. Iniciar sesión nunca reinicia un Field que ya está en vivo con
                    teléfonos vinculados: la cuenta se actualiza sin cortarlos.
                  </p>
                </div>
                <div className="settings-card">
                  <PhonePanel />
                </div>
              </>
            )}

            {tab === 'remote' && (
              <>
                <div className="settings-title">
                  <h3>Control remoto</h3>
                  <p className="hint">
                    Grabá y cambiá de escena desde el celular. En la misma Wi-Fi, la app sirve su propia página de
                    control; con la cuenta de InfiniHon abierta, el teléfono también entra desde otra red, sin dirección
                    ni token copiados a mano.
                  </p>
                </div>

                <div className="settings-card">
                  <div className="switch-list">
                    <label className="switch">
                      <input type="checkbox" checked={!!remote?.running} onChange={toggleRemote} />
                      <span>Permitir control remoto</span>
                    </label>
                  </div>
                  <p className="hint">
                    Vías: la red local (dirección con token, cambia en cada arranque) y, si hay cuenta abierta, el
                    túnel de Atelier. <strong>Qué queda expuesto con la cuenta:</strong> vincular cámara y micrófono de
                    un teléfono a esta PC, y estos comandos: grabar, cambiar de escena, tanda y cortar la transmisión.
                    No incluye teclado, archivos ni configuración. Para cerrarlo, cerrá sesión o apagá este interruptor.
                  </p>
                  <p className="hint">
                    Túnel por cuenta: {remote?.relay ? 'conectado' : 'sin conectar (revisá la cuenta y el relay)'}.
                  </p>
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
                        Abrí esa dirección en el celular, con la PC y el teléfono en la misma red. Si Windows pregunta por
                        el firewall, permitir en redes privadas. La dirección cambia al reiniciar la app: volvé a
                        activarlo.
                      </p>
                    </>
                  ) : (
                    <p className="hint">
                      Al activarlo aparece una dirección con token para tu teléfono. Una página web externa (por ejemplo
                      un sitio HTTPS) no puede conectarse a este servidor local por HTTP: usá la dirección que muestra la
                      app.
                    </p>
                  )}
                  {remote?.error && <p className="hint warn">{remote.error}</p>}
                </div>
              </>
            )}

            {tab === 'diag' && (
              <>
                <div className="settings-title">
                  <h3>Diagnóstico</h3>
                  <p className="hint">Qué detectó ATELIER en este equipo y dónde quedan los archivos.</p>
                </div>

                <div className="settings-card">
                  <h4>Motor y equipo</h4>
                  <div className="diag">
                    <div className="diag-row">
                      <span>ffmpeg</span>
                      <strong className={probe?.available ? 'ok' : 'bad'}>
                        {probe ? (probe.available ? 'disponible' : 'no encontrado') : 'comprobando…'}
                      </strong>
                    </div>
                    {probe?.version && <code className="diag-path">{probe.version}</code>}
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
                      </>
                    )}
                  </div>
                  {probe && !probe.available && (
                    <p className="hint warn">
                      Instala ffmpeg o coloca el ejecutable en el PATH. Sin ffmpeg puedes grabar en WebM, pero no
                      transmitir RTMP.
                    </p>
                  )}
                </div>

                {info && (
                  <div className="settings-card">
                    <h4>Archivos</h4>
                    <div className="diag">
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
                    </div>
                    <code className="diag-path">{info.configPath}</code>
                  </div>
                )}
              </>
            )}

            {tab === 'project' && (
              <>
                <div className="settings-title">
                  <h3>Proyecto</h3>
                  <p className="hint">
                    ATELIER guarda la configuración automáticamente en el equipo. No requiere cuenta ni nube.
                  </p>
                </div>

                <div className="settings-card">
                  <h4>Atajos de teclado</h4>
                  <div className="diag">
                    <div className="diag-row">
                      <span>Corte</span>
                      <strong className="mono">C</strong>
                    </div>
                    <div className="diag-row">
                      <span>Transición</span>
                      <strong className="mono">T</strong>
                    </div>
                    <div className="diag-row">
                      <span>Tanda publicitaria</span>
                      <strong className="mono">A</strong>
                    </div>
                    <div className="diag-row">
                      <span>Grabar</span>
                      <strong className="mono">R</strong>
                    </div>
                    <div className="diag-row">
                      <span>Escenas</span>
                      <strong className="mono">1–9</strong>
                    </div>
                  </div>
                </div>

                <div className="settings-card">
                  <h4>Copias de proyecto</h4>
                  <p className="hint">
                    Guardá escenas, fuentes, parrilla y ajustes en un archivo, o abrí uno guardado. El guardado
                    automático del equipo sigue funcionando igual.
                  </p>
                  <div className="row-actions">
                    <button className="btn btn-small" onClick={saveProjectCopy} disabled={!window.atelier?.project}>
                      Guardar copia…
                    </button>
                    <button className="btn btn-small" onClick={openProjectCopy} disabled={!window.atelier?.project}>
                      Abrir proyecto…
                    </button>
                  </div>
                  <p className="hint wrap-anywhere">
                    {fileMsg || 'Un archivo por proyecto: ideal para llevar la producción a otra PC.'}
                  </p>
                </div>

                <div className="settings-card">
                  <h4>Acceso con InfiniHon</h4>
                  <p className="hint">
                    El emisor de InfiniHon y el cliente público de Atelier vienen cargados de fábrica. Si InfiniHon te
                    da un client_id propio para la app de escritorio, pegalo acá: manda el que guardes y cambiarlo cierra
                    la sesión abierta.
                  </p>
                  <div className="field-grid">
                    <label className="field field-wide">
                      <span>Emisor (issuer)</span>
                      <input
                        value={accountIssuer}
                        onChange={(event) => setAccountIssuer(event.target.value)}
                        placeholder="https://id.infinihon.tv"
                        type="text"
                        spellCheck={false}
                        autoComplete="off"
                      />
                    </label>
                    <label className="field field-wide">
                      <span>client_id nativo</span>
                      <input
                        value={accountClient}
                        onChange={(event) => setAccountClient(event.target.value)}
                        placeholder="atelier-studio"
                        type="text"
                        spellCheck={false}
                        autoComplete="off"
                      />
                    </label>
                  </div>
                  <div className="row-actions">
                    <button className="btn btn-small" onClick={saveAccountConfig} disabled={!window.atelier?.account}>
                      Guardar acceso
                    </button>
                  </div>
                  <p className="hint">
                    Redirect a registrar en InfiniHon para este cliente, exacto y sin barra final. Si al entrar el
                    navegador responde «invalid redirect_uri», es justamente esto lo que falta.
                  </p>
                  <div className="row-actions">
                    <code className="mono">{account?.redirectUri || 'http://127.0.0.1:45871/callback'}</code>
                    <button className="btn btn-small" onClick={copyRedirect} disabled={!account?.redirectUri}>
                      Copiar redirect
                    </button>
                  </div>
                  <p className="hint">
                    {accountMsg ||
                      (account?.signedIn
                        ? `Sesión abierta como ${account.profile?.email || account.profile?.name || 'operador'}.`
                        : 'Sin sesión de InfiniHon abierta en este equipo.')}
                  </p>
                </div>

                <div className="settings-card">
                  <h4>Acceso</h4>
                  <p className="hint">
                    Este equipo recuerda el ingreso y no vuelve a pedir la pantalla de acceso. Bloquearlo la olvida
                    —también la sesión de InfiniHon, si entraste así— y vuelve al acceso ahora; las escenas, las fuentes y
                    los archivos no se tocan.
                  </p>
                  <div className="row-actions">
                    <button className="btn btn-small" onClick={lockSession}>
                      Cerrar sesión y bloquear
                    </button>
                  </div>
                </div>

                <div className="settings-card">
                  <h4>Datos</h4>
                  <p className="hint">Restablecer borra escenas, fuentes y ajustes y vuelve a los valores de fábrica.</p>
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
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
