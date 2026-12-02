import { useEffect, useState } from 'react';
import { addLog, addSource, addSources, createSource, setPhoneLinks, setPhonePairing, setPhoneStatus } from '../state/store';
import { useStore } from '../state/useStore';
import type { DesktopSource, EncoderProbe, PhoneInfo, PhonePairing, ScanResult, Source, SourceKind } from '../types';

type Kinds = SourceKind | 'folder';

const KINDS: { kind: Kinds; label: string; hint: string; icon: string }[] = [
  { kind: 'camera', label: 'Cámara', hint: 'Webcam, capturadora USB o HDMI', icon: '◉' },
  { kind: 'display', label: 'Pantalla / ventana', hint: 'Captura del escritorio', icon: '▣' },
  { kind: 'folder', label: 'Carpeta completa', hint: 'Importa todos los videos de una carpeta', icon: '▦' },
  { kind: 'media', label: 'Archivo de video', hint: 'MP4, MKV, MOV, WEBM', icon: '▶' },
  { kind: 'audio', label: 'Archivo de audio', hint: 'MP3, WAV, AAC', icon: '♪' },
  { kind: 'image', label: 'Imagen', hint: 'PNG, JPG, GIF, WEBP', icon: '▤' },
  { kind: 'text', label: 'Texto / cintillo', hint: 'Titulares y lower thirds', icon: 'T' },
  { kind: 'color', label: 'Color sólido', hint: 'Fondos y cortinas', icon: '■' },
  { kind: 'mjpeg', label: 'Secuencia IP (MJPEG)', hint: 'Cámaras IP por HTTP', icon: '≈' },
  { kind: 'stream', label: 'Señal profesional', hint: 'RTSP, SRT, RTMP, HLS, NDI o SDI', icon: '⇄' },
  { kind: 'phone', label: 'Atelier Field', hint: 'Cámara y micrófono desde un teléfono por WebRTC', icon: '☎' },
];

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

const streamBaseName = (url: string) => {
  const clean = url.trim().replace(/^[a-z0-9+.-]+:\/\//i, '').replace(/\?.*$/, '');
  const host = clean.split('/')[0];
  return host || 'Señal';
};

export function AddSourceModal({ onClose }: { onClose: () => void }) {
  const state = useStore();
  const [kind, setKind] = useState<Kinds | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [desktop, setDesktop] = useState<DesktopSource[]>([]);
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [folder, setFolder] = useState<ScanResult | null>(null);
  const [mode, setMode] = useState<'playlist' | 'separate'>('playlist');
  const [probe, setProbe] = useState<EncoderProbe | null>(null);
  const [streamFormat, setStreamFormat] = useState<NonNullable<Source['streamFormat']>>('auto');
  const [phone, setPhone] = useState<PhoneInfo | null>(null);
  const [pairing, setPairing] = useState<PhonePairing | null>(null);
  const [phoneSeconds, setPhoneSeconds] = useState(0);
  const [phoneLabel, setPhoneLabel] = useState('');
  const [phoneBusy, setPhoneBusy] = useState(false);

  useEffect(() => {
    navigator.mediaDevices
      ?.enumerateDevices()
      .then((list) => setDevices(list.filter((device) => device.kind === 'videoinput')))
      .catch(() => setDevices([]));
  }, []);

  useEffect(() => {
    if (kind !== 'stream') return;
    window.atelier.encoder
      .probe()
      .then(setProbe)
      .catch(() => setProbe(null));
  }, [kind]);

  useEffect(() => {
    if (kind !== 'phone') return;
    void refreshPhone().then(setPhone);
  }, [kind]);

  useEffect(() => {
    if (kind !== 'phone' || !phone?.running) return;
    const timer = window.setInterval(() => {
      void refreshPhone().then(setPhone);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [kind, phone?.running]);

  useEffect(() => {
    if (!pairing) {
      setPhoneSeconds(0);
      return;
    }
    const tick = () => setPhoneSeconds(Math.max(0, Math.round((pairing.expiresAt - Date.now()) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [pairing]);

  useEffect(() => {
    if (kind !== 'display') return;
    setLoading(true);
    window.atelier.desktop
      .sources()
      .then(setDesktop)
      .catch(() => addLog('error', 'No se pudieron listar las pantallas'))
      .finally(() => setLoading(false));
  }, [kind]);

  const finish = (source: Source) => {
    addSource(state.activeSceneId, source);
    onClose();
  };

  const pickFile = async (sourceKind: SourceKind) => {
    const filters =
      sourceKind === 'audio'
        ? [{ name: 'Audio', extensions: ['mp3', 'wav', 'aac', 'm4a', 'ogg', 'flac'] }]
        : sourceKind === 'image'
          ? [{ name: 'Imagen', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
          : [{ name: 'Video', extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v', 'ts', 'mxf'] }];
    const path = await window.atelier.dialog.open({ title: 'Seleccionar archivo', filters });
    if (!path || typeof path !== 'string') return;
    finish(createSource(sourceKind, { name: baseName(path), src: path, fit: 'contain' }));
  };

  const choose = async (selected: Kinds) => {
    setKind(selected);
    if (selected === 'text') finish(createSource('text'));
    if (selected === 'color') finish(createSource('color', { color: '#111512' }));
    if (selected === 'media' || selected === 'image' || selected === 'audio') await pickFile(selected);
    if (selected === 'folder') await pickFolder();
  };

  const refreshPhone = async (): Promise<PhoneInfo | null> => {
    if (!window.atelier?.phone) return null;
    const info = await window.atelier.phone.status();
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
    return info;
  };

  const startPhone = async () => {
    setLoading(true);
    try {
      const started = await window.atelier.phone.start();
      if (!started.ok) {
        addLog('error', started.error || 'Atelier Field no pudo iniciar');
        return;
      }
      await refreshPhone();
      const pairing = await window.atelier.phone.createPairing({ label: phoneLabel.trim() });
      if (pairing.ok === false) {
        addLog('error', (pairing as unknown as { error?: string }).error || 'No se pudo generar el código');
        return;
      }
      setPairing(pairing);
      for (const warning of pairing.warnings || []) addLog('warn', warning);
    } finally {
      setLoading(false);
    }
  };

  const pickFolder = async () => {
    const dir = await window.atelier.dialog.openFolder({ title: 'Carpeta de videos' });
    if (!dir) return;
    setLoading(true);
    try {
      const result = await window.atelier.file.scan(dir, ['video']);
      if (!result.ok) {
        addLog('error', result.error || 'No se pudo leer la carpeta');
        setFolder(null);
        return;
      }
      setFolder(result);
      if (!result.files.length) addLog('warn', 'La carpeta no tiene videos compatibles');
    } finally {
      setLoading(false);
    }
  };

  const importFolder = () => {
    if (!folder || !folder.files.length) return;
    const name = baseName(folder.folder || 'Carpeta').replace(/\.[^.]+$/, '');
    if (mode === 'playlist') {
      const source = createSource('playlist', {
        name,
        playlist: folder.files.map((file) => file.path),
        fit: 'contain',
        loop: true,
      });
      addSources(state.activeSceneId, [source]);
      addLog('ok', `Lista "${name}" creada con ${folder.files.length} videos`);
    } else {
      const sources = folder.files.map((file) =>
        createSource('media', {
          name: file.name.replace(/\.[^.]+$/, ''),
          src: file.path,
          fit: 'contain',
          visible: false,
        }),
      );
      addSources(state.activeSceneId, sources);
      addLog('info', 'Las fuentes se agregaron ocultas: activa las que quieras al aire');
    }
    onClose();
  };

  return (
    <div className="modal-backdrop" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal wide">
        <header className="modal-head">
          <h2>Agregar fuente</h2>
          <button className="icon-btn" onClick={onClose} title="Cerrar">
            ✕
          </button>
        </header>

        <div className="modal-body">
          {!kind && (
            <div className="kind-grid">
              {KINDS.map((item) => (
                <button key={item.kind} className="kind-card" onClick={() => choose(item.kind)}>
                  <span className="kind-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                  <span className="kind-body">
                    <strong>{item.label}</strong>
                    <span>{item.hint}</span>
                  </span>
                </button>
              ))}
            </div>
          )}

          {kind === 'camera' && (
            <div className="pick-list">
              {devices.length === 0 && <p className="empty">No se detectaron cámaras. Conecta un dispositivo y reintenta.</p>}
              {devices.map((device, index) => (
                <button
                  key={device.deviceId || index}
                  className="pick-item"
                  onClick={() =>
                    finish(
                      createSource('camera', {
                        name: device.label || `Cámara ${index + 1}`,
                        deviceId: device.deviceId || undefined,
                        fit: 'contain',
                      }),
                    )
                  }
                >
                  <strong>{device.label || `Cámara ${index + 1}`}</strong>
                  <span>Entrada de video y audio</span>
                </button>
              ))}
            </div>
          )}

          {kind === 'display' && (
            <div className="pick-list">
              {loading && <p className="empty">Buscando pantallas y ventanas…</p>}
              {desktop.map((source) => (
                <button
                  key={source.id}
                  className="pick-item with-thumb"
                  onClick={() => finish(createSource('display', { name: source.name, deviceId: source.id, fit: 'contain' }))}
                >
                  {source.thumbnail && <img src={source.thumbnail} alt="" />}
                  <strong>{source.name}</strong>
                </button>
              ))}
            </div>
          )}

          {kind === 'folder' && (
            <div className="form-stack">
              <div className="row-actions">
                <button className="btn btn-small" onClick={pickFolder} disabled={loading}>
                  {loading ? 'Leyendo carpeta…' : folder ? 'Elegir otra carpeta…' : 'Elegir carpeta…'}
                </button>
                <button className="btn btn-small btn-ghost" onClick={() => setKind(null)}>
                  Volver
                </button>
              </div>

              {folder && (
                <>
                  <div className="folder-summary">
                    <strong>{baseName(folder.folder || '')}</strong>
                    <span className="hint">
                      {folder.files.length} videos · {folder.folder}
                    </span>
                    {folder.truncated && <span className="hint warn">Se listaron los primeros 2000 archivos</span>}
                  </div>

                  <label className="field">
                    <span>Cómo importar</span>
                    <select value={mode} onChange={(event) => setMode(event.target.value as 'playlist' | 'separate')}>
                      <option value="playlist">Lista de reproducción (un solo reproductor, en orden)</option>
                      <option value="separate">Fuentes individuales (agregar ocultas)</option>
                    </select>
                  </label>
                  <p className="hint">
                    La lista de reproducción usa un único decodificador: ideal para equipos antiguos con muchos clips.
                  </p>

                  <div className="file-list">
                    {folder.files.slice(0, 120).map((file) => (
                      <div key={file.path} className="file-row">
                        <span className="file-name">{file.name}</span>
                        <span className="mono">{Math.max(1, Math.round(file.size / (1024 * 1024)))} MB</span>
                      </div>
                    ))}
                    {folder.files.length > 120 && (
                      <p className="hint">… y {folder.files.length - 120} archivos más</p>
                    )}
                  </div>

                  <div className="row-actions">
                    <button className="btn btn-primary" onClick={importFolder} disabled={!folder.files.length}>
                      {mode === 'playlist' ? 'Crear lista de reproducción' : `Agregar ${folder.files.length} fuentes`}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {kind === 'phone' && (
            <div className="form-stack">
              {!phone || !phone.running ? (
                <>
                  <p className="hint">
                    Atelier Field recibe la cámara y el micrófono de un teléfono por WebRTC. Al activarlo, ATELIER abre
                    únicamente el servidor de señalización de esta función: no expone el control remoto ni otras APIs.
                  </p>
                  <div className="row-actions">
                    <button className="btn btn-primary" onClick={startPhone} disabled={loading}>
                      {loading ? 'Activando…' : 'Activar Atelier Field'}
                    </button>
                    <button className="btn btn-ghost" onClick={() => setKind(null)}>
                      Volver
                    </button>
                  </div>
                  {phone?.phase === 'error' && <p className="hint warn">No se pudo iniciar el servicio. Revisá Ajustes → Atelier Field.</p>}
                </>
              ) : (
                <>
                  <div className="row-actions">
                    <button className="btn btn-small btn-primary" onClick={startPhone} disabled={phoneBusy}>
                      {pairing ? 'Generar otro código' : 'Generar código y QR'}
                    </button>
                    {pairing && (
                      <button className="btn btn-small btn-ghost" onClick={() => setPairing(null)}>
                        Ocultar QR
                      </button>
                    )}
                  </div>
                  <label className="field">
                    <span>Nombre del teléfono</span>
                    <input
                      type="text"
                      placeholder="Reportero calle"
                      maxLength={60}
                      value={phoneLabel}
                      onChange={(event) => setPhoneLabel(event.target.value)}
                    />
                  </label>
                  {pairing && (
                    <div className="phone-pair">
                      <div className="phone-qr" dangerouslySetInnerHTML={{ __html: pairing.qrSvg }} />
                      <div className="phone-pair-info">
                        <span className="micro-label">Código</span>
                        <code className="phone-code">{pairing.displayCode}</code>
                        {pairing.localLink && <code className="diag-path">{pairing.localLink}</code>}
                        <p className="hint">
                          Escaneá el QR o abrí la dirección en el teléfono. El código es de un solo uso y vence en{' '}
                          {phoneSeconds > 0 ? `${Math.floor(phoneSeconds / 60)}:${String(phoneSeconds % 60).padStart(2, '0')}` : 'vencido'}.
                        </p>
                        {phone.localUrls.length > 0 && pairing.localLink && (
                          <p className="hint">
                            En esta PC podés probar sin teléfono abriendo el enlace local. En el celular hace falta HTTPS
                            (certificado o servicio público WSS) para que el navegador permita cámara y micrófono.
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                  <div className="section-head">
                    <h3>Teléfonos vinculados</h3>
                  </div>
                  {phone.links.length === 0 && <p className="empty">Ninguno todavía. Generá un código y escanealo.</p>}
                  {phone.links.map((link) => (
                    <button
                      key={link.id}
                      className="pick-item"
                      onClick={() => {
                        addSource(
                          state.activeSceneId,
                          createSource('phone', { name: `Phone · ${link.label}`, phoneLinkId: link.id, fit: 'contain' }),
                        );
                        onClose();
                      }}
                    >
                      <strong>
                        {link.label} · {link.state}
                      </strong>
                      <span>
                        {link.peer?.name || 'Teléfono'}
                        {link.metrics?.rttMs != null ? ` · ${Math.round(link.metrics.rttMs)} ms` : ''}
                        {link.metrics?.fps != null ? ` · ${link.metrics.fps.toFixed(0)} fps` : ''}
                      </span>
                    </button>
                  ))}
                  <div className="row-actions">
                    <button
                      className="btn btn-ghost"
                      onClick={async () => {
                        setPhoneBusy(true);
                        await window.atelier.phone.stop();
                        await refreshPhone();
                        setPairing(null);
                        setPhoneBusy(false);
                      }}
                      disabled={phoneBusy}
                    >
                      Apagar servicio
                    </button>
                    <button className="btn btn-ghost" onClick={() => setKind(null)}>
                      Volver
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {kind === 'mjpeg' && (
            <div className="form-stack">
              <label className="field">
                <span>URL de la secuencia</span>
                <input
                  type="text"
                  autoFocus
                  placeholder="http://192.168.0.10:8080/video.mjpg"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                />
              </label>
              <div className="row-actions">
                <button
                  className="btn btn-primary"
                  disabled={!url.trim()}
                  onClick={() => finish(createSource('mjpeg', { name: 'Cámara IP', url: url.trim(), fit: 'contain' }))}
                >
                  Agregar
                </button>
                <button className="btn btn-ghost" onClick={onClose}>
                  Cancelar
                </button>
              </div>
              <p className="hint">Para cámaras IP que publican MJPEG por HTTP. Para RTSP, SRT o NDI usá «Señal profesional».</p>
            </div>
          )}

          {kind === 'stream' && (
            <div className="form-stack">
              <label className="field">
                <span>Dirección de la señal</span>
                <input
                  type="text"
                  autoFocus
                  placeholder="rtsp://192.168.0.20:554/stream1"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                />
              </label>
              <label className="field">
                <span>Formato</span>
                <select
                  value={streamFormat}
                  onChange={(event) => setStreamFormat(event.target.value as NonNullable<Source['streamFormat']>)}>
                  <option value="auto">Detectar automáticamente</option>
                  <option value="rtsp">RTSP (cámaras IP)</option>
                  <option value="srt">SRT (enlace de contribución)</option>
                  <option value="http">HTTP / HLS</option>
                  <option value="rtmp">RTMP</option>
                  <option value="udp">UDP / MPEG-TS</option>
                  <option value="ndi" disabled={!!probe && !probe.ndi}>
                    NDI {probe && !probe.ndi ? '(no disponible en este ffmpeg)' : ''}
                  </option>
                  <option value="decklink" disabled={!!probe && !probe.decklink}>
                    SDI/HDMI DeckLink {probe && !probe.decklink ? '(no disponible)' : ''}
                  </option>
                </select>
              </label>
              <p className="hint">
                ATELIER decodifica la señal con ffmpeg y la entrega al motor como H.264: cámaras IP, enlaces SRT, HLS o equipos NDI.
              </p>
              {probe && !probe.ndi && (
                <p className="hint">
                  El ffmpeg instalado no trae NDI ni DeckLink. RTSP, SRT, RTMP, HTTP y UDP funcionan sin nada extra.
                </p>
              )}
              <div className="row-actions">
                <button
                  className="btn btn-primary"
                  disabled={!url.trim()}
                  onClick={() =>
                    finish(
                      createSource('stream', {
                        name: streamBaseName(url),
                        url: url.trim(),
                        streamFormat,
                        fit: 'contain',
                      }),
                    )
                  }
                >
                  Agregar señal
                </button>
                <button className="btn btn-ghost" onClick={() => setKind(null)}>
                  Volver
                </button>
              </div>
            </div>
          )}

          {kind && kind !== 'camera' && kind !== 'display' && kind !== 'mjpeg' && kind !== 'stream' && kind !== 'phone' && kind !== 'folder' && (
            <div className="row-actions">
              <button className="btn btn-small" onClick={() => pickFile(kind as SourceKind)}>
                Elegir archivo…
              </button>
              <button className="btn btn-small btn-ghost" onClick={() => setKind(null)}>
                Volver
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
