import { useEffect, useState } from 'react';
import { PHONE_STATE_LABEL, addLog, addSource, createSource, setPhoneLinks, setPhonePairing, setPhoneStatus } from '../state/store';
import { useStore } from '../state/useStore';
import type { PhoneAccountInfo, PhoneInfo, PhoneLink, PhoneMetrics, PhoneSenderStats } from '../types';

const formatMs = (seconds: number) => {
  const total = Math.max(0, Math.ceil(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
};

const metricText = (value: number | undefined, suffix = '', decimals = 0) =>
  typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(decimals)}${suffix}` : '—';

const STATE_CLASS: Record<PhoneLink['state'], string> = {
  esperando: 'is-waiting',
  conectando: 'is-connecting',
  conectado: 'is-connected',
  reconectando: 'is-reconnecting',
  desconectado: 'is-off',
};

export function PhoneLinkCard({ link, onRemove }: { link: PhoneLink; onRemove: (id: string) => void }) {
  const receiver: PhoneMetrics | null = link.metrics;
  const sender: PhoneSenderStats | null = link.phoneStats;
  const state = PHONE_STATE_LABEL[link.state] || link.state;
  return (
    <div className={`phone-link ${STATE_CLASS[link.state] || ''}`}>
      <div className="phone-link-head">
        <span className={`phone-dot ${STATE_CLASS[link.state]}`} />
        <strong>{link.label}</strong>
        <em className="phone-state">{state}</em>
        {link.attached && <span className="tag">en escena</span>}
        {link.pgm.onAir && <span className="tag tag-live">PGM</span>}
      </div>
      <div className="phone-link-detail">
        {link.peer?.name || 'Teléfono'}
        {link.peer?.platform ? ` · ${link.peer.platform}` : ''}
        {link.detail ? ` · ${link.detail}` : ''}
      </div>
      <div className="phone-metrics">
        <div>
          <span>Latencia (RTT)</span>
          <strong>{metricText(receiver?.rttMs, ' ms')}</strong>
        </div>
        <div>
          <span>FPS recibidos</span>
          <strong>{metricText(receiver?.fps, '', 1)}</strong>
        </div>
        <div>
          <span>Bitrate</span>
          <strong>{metricText(receiver?.bitrateKbps, ' kbps')}</strong>
        </div>
        <div>
          <span>Pérdida</span>
          <strong>{metricText(receiver?.lossPercent, ' %', receiver?.lossPercent != null && receiver.lossPercent < 10 ? 2 : 1)}</strong>
        </div>
        <div>
          <span>Cuadros perdidos</span>
          <strong>{metricText(receiver?.framesDropped)}</strong>
        </div>
        <div>
          <span>Resolución</span>
          <strong>{receiver?.width && receiver?.height ? `${receiver.width}×${receiver.height}` : '—'}</strong>
        </div>
      </div>
      <div className="phone-link-foot">
        <span className="hint">
          Teléfono: {metricText(sender?.fps, ' fps', 0)} · {metricText(sender?.bitrateKbps, ' kbps')} ·{' '}
          {metricText(sender?.batteryPercent, '%')} batería
        </span>
        <button className="btn btn-small btn-danger" onClick={() => onRemove(link.id)}>
          Desconectar
        </button>
      </div>
    </div>
  );
}

export function PhonePanel() {
  const state = useStore();
  const phone = state.phone;
  const [busy, setBusy] = useState(false);
  const [remaining, setRemaining] = useState(0);
  const [label, setLabel] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [config, setConfig] = useState<Record<string, unknown> | null>(null);
  const [configBusy, setConfigBusy] = useState(false);

  useEffect(() => {
    const pairing = phone.pairing;
    if (!pairing) {
      setRemaining(0);
      return;
    }
    const tick = () => setRemaining(Math.max(0, Math.round((pairing.expiresAt - Date.now()) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [phone.pairing]);

  const primaryLink = phone.links[0] || null;

  const refreshInfo = async () => {
    if (!window.atelier?.phone) return;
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
      relay: info.relay,
      account: info.account,
      warnings: info.warnings,
      links: info.links,
    });
  };

  const startService = async () => {
    if (!window.atelier?.phone) return;
    setBusy(true);
    try {
      const result = await window.atelier.phone.start();
      await refreshInfo();
      if (!result.ok) addLog('error', result.error || 'Atelier Field no pudo iniciar');
      else addLog('ok', 'Atelier Field activo: generá un código para vincular un teléfono');
    } finally {
      setBusy(false);
    }
  };

  const createPairing = async () => {
    if (!window.atelier?.phone) return;
    setBusy(true);
    try {
      const pairing = await window.atelier.phone.createPairing({ label: label.trim() });
      if (pairing.ok === false) {
        addLog('error', (pairing as unknown as { error?: string }).error || 'No se pudo generar el código');
        return;
      }
      setPhonePairing(pairing);
      await refreshInfo();
      for (const warning of pairing.warnings || []) addLog('warn', warning);
    } finally {
      setBusy(false);
    }
  };

  const cancelPairing = async () => {
    await window.atelier?.phone?.cancelPairing(phone.pairing?.code);
    setPhonePairing(null);
  };

  const removeLink = async (id: string) => {
    const result = await window.atelier?.phone?.revoke(id);
    if (!result?.ok) addLog('warn', 'Ese enlace ya estaba desconectado');
    setPhoneLinks(phone.links.filter((link) => link.id !== id));
    await refreshInfo();
  };

  const stopService = async () => {
    setBusy(true);
    try {
      await window.atelier?.phone?.stop();
      setPhoneLinks([]);
      setPhonePairing(null);
      await refreshInfo();
      addLog('info', 'Atelier Field detenido: no queda ningún puerto abierto');
    } finally {
      setBusy(false);
    }
  };

  const addPhoneSource = (link?: PhoneLink) => {
    const chosen = link || primaryLink;
    const name = chosen ? `Phone · ${chosen.label}` : 'Atelier Field';
    addSource(
      state.activeSceneId,
      createSource('phone', {
        name,
        phoneLinkId: chosen?.id,
        fit: 'contain',
      }),
    );
    if (!chosen) {
      addLog('warn', 'La fuente quedó esperando: vinculá un teléfono para que reciba imagen');
    }
    setPhonePairing(null);
  };

  const openConfig = async () => {
    const data = await window.atelier?.phone?.config();
    if (data) setConfig(data.config);
    setShowAdvanced(true);
  };

  const saveConfig = async (patch: Record<string, unknown>) => {
    setConfigBusy(true);
    try {
      const result = await window.atelier?.phone?.setConfig(patch);
      if (result?.config) setConfig(result.config);
      if (!result?.ok && result?.error) addLog('error', result.error);
      else addLog('ok', 'Configuración de Atelier Field guardada');
      await refreshInfo();
    } finally {
      setConfigBusy(false);
    }
  };

  return (
    <div className="phone-panel">
      <div className={`phone-status ${phone.status}`}>
        <div>
          <span className="micro-label">Servicio de señalización</span>
          <strong>
            {phone.status === 'running'
              ? `Activo · puerto ${phone.port}${phone.secure ? ' · TLS' : ''}`
              : phone.status === 'starting'
                ? 'Iniciando…'
                : phone.status === 'error'
                  ? 'No disponible'
                  : 'Apagado'}
          </strong>
        </div>
        <div className="row-actions">
          {phone.status === 'running' ? (
            <button className="btn btn-small btn-ghost" onClick={stopService} disabled={busy}>
              Apagar
            </button>
          ) : (
            <button className="btn btn-small" onClick={startService} disabled={busy}>
              Activar
            </button>
          )}
          <button className="btn btn-small btn-ghost" onClick={openConfig}>
            Configuración
          </button>
        </div>
      </div>

      <PhoneAccountCard account={phone.account} onChanged={refreshInfo} />

      <p className="hint">
        Atelier Field recibe cámara y micrófono por WebRTC. La PC es la que llama: el teléfono solo recibe la oferta y
        responde. La vinculación usa un código de un solo uso (5 minutos) y una sesión temporal que se puede cortar acá.
      </p>
      {phone.relay?.enabled && (
        <p className={`hint ${phone.relay.connected ? '' : 'warn'}`}>
          {phone.relay.connected
            ? `Fuera de la LAN listo: los teléfonos en 4G u otra WiFi pueden vincularse${
                phone.relay.phones ? ` (${phone.relay.phones} conectado${phone.relay.phones === 1 ? '' : 's'})` : ''
              }.`
            : `Conectando con el servicio de relay${phone.relay.attempts ? ` (intento ${phone.relay.attempts})` : ''}… Los teléfonos de la LAN funcionan igual.`}
        </p>
      )}
      {phone.account?.loggedIn && phone.relay?.enabled && !phone.relay.connected && phone.relay.lastError && (
        <p className="hint warn">
          La cuenta no pudo registrarse en el relay ({phone.relay.lastError}). Si el token venció, cerrá y volvé a
          iniciar sesión.
        </p>
      )}
      {phone.warnings.map((warning) => (
        <p key={warning} className="hint warn">
          {warning}
        </p>
      ))}

      {phone.status === 'running' && (
        <div className="phone-pair-box">
          <label className="field">
            <span>Nombre del teléfono (opcional)</span>
            <input
              type="text"
              placeholder="Reportero calle"
              value={label}
              maxLength={60}
              onChange={(event) => setLabel(event.target.value)}
            />
          </label>
          <div className="row-actions">
            <button className="btn btn-small btn-primary" onClick={createPairing} disabled={busy}>
              {phone.pairing ? 'Generar otro código' : 'Generar código y QR'}
            </button>
            {phone.pairing && (
              <button className="btn btn-small btn-ghost" onClick={cancelPairing}>
                Anular código
              </button>
            )}
          </div>

          {phone.pairing && (
            <div className="phone-pair">
              <div className="phone-qr" dangerouslySetInnerHTML={{ __html: phone.pairing.qrSvg }} />
              <div className="phone-pair-info">
                <span className="micro-label">Código de vinculación</span>
                <code className="phone-code">{phone.pairing.displayCode}</code>
                <span className="hint">Vence en {formatMs(remaining)}</span>
                {phone.pairing.localLink && (
                  <>
                    <span className="micro-label">Abrir en el teléfono (misma Wi-Fi)</span>
                    <code className="diag-path">{phone.pairing.localLink}</code>
                  </>
                )}
                <div className="row-actions">
                  <button
                    className="btn btn-small"
                    onClick={() => void navigator.clipboard.writeText(phone.pairing?.appLink || phone.pairing?.localLink || '')}
                  >
                    Copiar enlace
                  </button>
                  <button className="btn btn-small btn-ghost" onClick={() => setPhonePairing(null)}>
                    Ocultar
                  </button>
                </div>
                <p className="hint">
                  Escaneá el QR con el teléfono o abrí la dirección. Para reporteros fuera de la red hace falta un
                  servicio de señalización público (WSS) y TURN: está en «Configuración».
                </p>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="section-head">
        <h3>Teléfonos vinculados</h3>
        <button className="btn btn-small" onClick={() => addPhoneSource()} disabled={phone.status !== 'running'}>
          + Fuente
        </button>
      </div>

      {phone.links.length === 0 && <p className="empty">Ningún teléfono vinculado todavía.</p>}
      {phone.links.map((link) => (
        <PhoneLinkCard key={link.id} link={link} onRemove={removeLink} />
      ))}

      {phone.status !== 'running' && (
        <p className="hint">
          El servicio está apagado: no hay ningún puerto abierto. Al activarlo se levanta solo el servidor de
          señalización de Atelier Field, sin tocar el control remoto.
        </p>
      )}

      {showAdvanced && config && (
        <PhoneConfigForm
          config={config}
          busy={configBusy}
          onSave={saveConfig}
          onClose={() => setShowAdvanced(false)}
        />
      )}
    </div>
  );
}

/**
 * Cuenta del estudio.
 *
 * Es la forma de que Field entre desde cualquier red sin códigos: Studio y
 * Field inician sesión con la misma cuenta y el relay los encuentra en una
 * sala privada (`acc:<id>`). El token se queda en el proceso principal.
 */
function PhoneAccountCard({ account, onChanged }: { account?: PhoneAccountInfo; onChanged: () => Promise<void> }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState(account?.email || '');
  const [password, setPassword] = useState('');
  const [name, setName] = useState(account?.name || '');
  const [apiUrl, setApiUrl] = useState(account?.apiUrl || '');
  // La dirección viene embebida en el paquete: el operador no la ve salvo que
  // pida cambiarla. Si falta, el campo aparece para poder configurarla.
  const [editService, setEditService] = useState<boolean | null>(null);
  const showServiceInput = editService ?? !account?.apiUrl;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (account?.email) setEmail(account.email);
    if (account?.apiUrl) setApiUrl(account.apiUrl);
    if (account?.name) setName(account.name);
  }, [account?.email, account?.apiUrl, account?.name]);

  const submit = async () => {
    if (!window.atelier?.phone) return;
    setBusy(true);
    setError('');
    try {
      const payload = { email: email.trim(), password, apiUrl: apiUrl.trim(), ...(mode === 'register' ? { name } : {}) };
      const result =
        mode === 'register'
          ? await window.atelier.phone.register(payload)
          : await window.atelier.phone.login(payload);
      if (!result.ok) {
        setError(result.error || 'No se pudo iniciar sesión');
        addLog('warn', result.error || 'No se pudo iniciar sesión');
        return;
      }
      setPassword('');
      setEditService(null);
      addLog('ok', `Cuenta de Atelier conectada: ${result.account?.email || email}`);
      await onChanged();
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    setBusy(true);
    try {
      await window.atelier?.phone?.logout();
      setPassword('');
      addLog('info', 'Cuenta de Atelier desconectada');
      await onChanged();
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await window.atelier?.phone?.revokeAccount();
      if (!result?.ok) {
        setError(result?.error || 'No se pudieron revocar los accesos');
        return;
      }
      addLog('ok', 'Accesos de teléfonos revocados: los tokens anteriores ya no valen');
      await onChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="phone-account">
      <div className="section-head">
        <h3>Cuenta de Atelier</h3>
        <span className={`tag ${account?.loggedIn ? 'tag-live' : ''}`}>
          {account?.loggedIn ? 'conectada' : 'sin cuenta'}
        </span>
      </div>

      {account?.loggedIn ? (
        <>
          <p className="hint">
            <strong>{account.email}</strong> · estudio <code>{account.id}</code>
          </p>
          <p className={`hint ${account.relayUrl ? '' : 'warn'}`}>
            {account.relayUrl
              ? `Abrí Atelier Field en cualquier red e iniciá sesión con esta misma cuenta: el teléfono entra a tu estudio sin códigos (${account.relayUrl}).`
              : 'Falta la dirección del servicio de cuentas: no se puede llegar desde internet.'}
          </p>
          {error && <p className="hint warn">{error}</p>}
          <div className="row-actions">
            <button
              className="btn btn-small btn-ghost"
              onClick={revoke}
              disabled={busy}
              title="Invalida los tokens de todos los teléfonos vinculados a la cuenta"
            >
              Revocar accesos
            </button>
            <button className="btn btn-small btn-ghost" onClick={logout} disabled={busy}>
              Desconectar cuenta
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="hint">
            Con una cuenta, Atelier Field entra a tu estudio desde otra red sin escribir códigos. El código y el QR de
            abajo siguen funcionando para invitados.
          </p>
          {showServiceInput ? (
            <label className="field">
              <span>Servicio de cuentas (https://…)</span>
              <input
                type="url"
                placeholder="https://relay.midominio.com"
                value={apiUrl}
                onChange={(event) => setApiUrl(event.target.value)}
              />
            </label>
          ) : (
            <p className="hint">
              Servicio: <code>{apiUrl.replace(/^https?:\/\//, '')}</code>{' '}
              <button className="btn btn-small btn-ghost" onClick={() => setEditService(true)}>
                Cambiar
              </button>
            </p>
          )}
          <label className="field">
            <span>Correo</span>
            <input
              type="email"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          {mode === 'register' && (
            <label className="field">
              <span>Nombre del estudio (opcional)</span>
              <input type="text" maxLength={60} value={name} onChange={(event) => setName(event.target.value)} />
            </label>
          )}
          <label className="field">
            <span>Contraseña</span>
            <input
              type="password"
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          {error && <p className="hint warn">{error}</p>}
          <div className="row-actions">
            <button className="btn btn-small btn-primary" onClick={submit} disabled={busy}>
              {busy ? 'Conectando…' : mode === 'register' ? 'Crear cuenta' : 'Iniciar sesión'}
            </button>
            <button
              className="btn btn-small btn-ghost"
              onClick={() => setMode(mode === 'register' ? 'login' : 'register')}
            >
              {mode === 'register' ? 'Ya tengo cuenta' : 'Crear cuenta'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function PhoneConfigForm({
  config,
  busy,
  onSave,
  onClose,
}: {
  config: Record<string, unknown>;
  busy: boolean;
  onSave: (patch: Record<string, unknown>) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState({
    appUrl: String(config.appUrl || ''),
    publicSignalUrl: String(config.publicSignalUrl || ''),
    port: config.port ? String(config.port) : '',
    pairingTtlMinutes: String(config.pairingTtlMinutes || 5),
    graceSeconds: String(config.graceSeconds || 60),
    ice: Array.isArray(config.iceServers)
      ? (config.iceServers as { urls?: string | string[] }[])
          .map((server) => (Array.isArray(server.urls) ? server.urls.join(', ') : server.urls || ''))
          .join('\n')
      : '',
    turnUrls: Array.isArray(config.turnUrls) ? (config.turnUrls as string[]).join('\n') : '',
    turnSecret: '',
    tlsCert: String(config.tlsCert || ''),
    tlsKey: '',
    relaySecret: '',
  });
  const set = (patch: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...patch }));

  return (
    <div className="phone-config">
      <div className="section-head">
        <h3>Configuración de la conexión</h3>
        <button className="icon-btn" onClick={onClose} title="Cerrar">
          ✕
        </button>
      </div>
      <label className="field">
        <span>URL pública de Atelier Field</span>
        <input
          type="text"
          placeholder="https://atelier-graphics.vercel.app/"
          value={draft.appUrl}
          onChange={(event) => set({ appUrl: event.target.value })}
        />
      </label>
      <label className="field">
        <span>Servicio de señalización público (WSS)</span>
        <input
          type="text"
          placeholder="wss://senales.midominio.com/signal"
          value={draft.publicSignalUrl}
          onChange={(event) => set({ publicSignalUrl: event.target.value })}
        />
      </label>
      <p className="hint">
        Dejalo vacío para conexiones en la misma red (http/ws). Para reporteros fuera del estudio es obligatorio: una
        web HTTPS no puede abrir un WebSocket ws:// local.
      </p>
      <label className="field">
        <span>Servidores STUN/TURN (uno por línea)</span>
        <textarea
          rows={3}
          placeholder={'stun:stun.l.google.com:19302\nturn:turn.midominio.com:3478?transport=udp'}
          value={draft.ice}
          onChange={(event) => set({ ice: event.target.value })}
        />
      </label>
      <label className="field">
        <span>TURN con credenciales temporales (coturn)</span>
        <textarea
          rows={2}
          placeholder={'turn:turn.midominio.com:3478?transport=udp'}
          value={draft.turnUrls}
          onChange={(event) => set({ turnUrls: event.target.value })}
        />
      </label>
      <label className="field">
        <span>Secreto TURN (no se muestra ni se envía al teléfono)</span>
        <input
          type="password"
          placeholder="static-auth-secret de coturn"
          value={draft.turnSecret}
          onChange={(event) => set({ turnSecret: event.target.value })}
        />
      </label>
      <label className="field">
        <span>Certificado TLS para la señalización local (PEM)</span>
        <input
          type="text"
          placeholder="C:/certs/fullchain.pem (vacío = HTTP en la LAN)"
          value={draft.tlsCert}
          onChange={(event) => set({ tlsCert: event.target.value })}
        />
      </label>
      <div className="field-grid">
        <label className="field">
          <span>Clave privada TLS (no se muestra)</span>
          <input
            type="password"
            placeholder="C:/certs/privkey.pem"
            value={draft.tlsKey}
            onChange={(event) => set({ tlsKey: event.target.value })}
          />
        </label>
        <label className="field">
          <span>Secreto del relay público (no se muestra)</span>
          <input
            type="password"
            placeholder={config.relayConfigured ? 'configurado' : 'vacío = sin relay'}
            value={draft.relaySecret}
            onChange={(event) => set({ relaySecret: event.target.value })}
          />
        </label>
      </div>
      <div className="field-grid">
        <label className="field">
          <span>Puerto (vacío = automático)</span>
          <input type="number" min={1024} max={65535} value={draft.port} onChange={(event) => set({ port: event.target.value })} />
        </label>
        <label className="field">
          <span>Vigencia del código (min)</span>
          <input
            type="number"
            min={1}
            max={30}
            value={draft.pairingTtlMinutes}
            onChange={(event) => set({ pairingTtlMinutes: event.target.value })}
          />
        </label>
        <label className="field">
          <span>Espera de reconexión (s)</span>
          <input
            type="number"
            min={10}
            max={600}
            value={draft.graceSeconds}
            onChange={(event) => set({ graceSeconds: event.target.value })}
          />
        </label>
      </div>
      <div className="row-actions">
        <button
          className="btn btn-small btn-primary"
          disabled={busy}
          onClick={() =>
            onSave({
              appUrl: draft.appUrl,
              publicSignalUrl: draft.publicSignalUrl,
              port: draft.port ? Number(draft.port) : null,
              pairingTtlMinutes: Number(draft.pairingTtlMinutes) || 5,
              graceSeconds: Number(draft.graceSeconds) || 60,
              iceServers: draft.ice
                .split('\n')
                .map((line) => line.trim())
                .filter(Boolean)
                .map((url) => ({ urls: url })),
              turnUrls: draft.turnUrls
                .split('\n')
                .map((line) => line.trim())
                .filter(Boolean),
              ...(draft.turnSecret ? { turnSecret: draft.turnSecret } : {}),
              ...(draft.tlsCert && draft.tlsKey ? { tlsCert: draft.tlsCert, tlsKey: draft.tlsKey } : {}),
              ...(draft.relaySecret ? { relaySecret: draft.relaySecret } : {}),
            })
          }
        >
          Guardar y aplicar
        </button>
        <button className="btn btn-small btn-ghost" onClick={onClose}>
          Cerrar
        </button>
      </div>
      <p className="hint">
        TURN exige un servidor propio (coturn). Sin TURN, Atelier Field solo funciona cuando la red del teléfono permite
        la conexión directa: mismo Wi-Fi, o internet con NAT no simétrico y STUN.
      </p>
    </div>
  );
}

export function PhoneSummary({ info }: { info: PhoneInfo | null }) {
  if (!info) return null;
  return (
    <span className="hint">
      {info.running ? `${info.links.length} teléfono(s)` : 'servicio apagado'}
    </span>
  );
}
