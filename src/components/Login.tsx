import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AccountStatus } from '../types';
import logo from '../assets/atelier-primary.png';
import background from '../assets/login-bg.webp';

type SignInResult = { ok: boolean; error?: string };

export function Login({
  onEnter,
  account = null,
  onSignIn,
}: {
  onEnter: () => void;
  account?: AccountStatus | null;
  onSignIn?: () => Promise<SignInResult>;
}) {
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [oauthBusy, setOauthBusy] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || oauthBusy) return;
    if (!user.trim() || !password.trim()) {
      setError('Ingresá usuario y contraseña.');
      return;
    }
    setError('');
    setBusy(true);
    // Acceso de prueba: no hay backend, valida cualquier credencial completa.
    timer.current = window.setTimeout(onEnter, 450);
  };

  /*
   * InfiniHon: el proceso principal abre el navegador con PKCE y vuelve por
   * loopback. Acá solo se espera el resultado; la contraseña nunca pasa por la
   * app y el estado de la sesión lo administra el proceso principal.
   */
  const signInWithInfiniHon = async () => {
    if (!onSignIn || busy || oauthBusy) return;
    setError('');
    setOauthBusy(true);
    try {
      const result = await onSignIn();
      if (!result.ok) setError(result.error || 'InfiniHon no completó el acceso.');
    } catch (err) {
      setError(String((err as Error)?.message || err));
    } finally {
      setOauthBusy(false);
    }
  };

  const oauth = account?.configured === true;

  return (
    <main className="login-screen" style={{ backgroundImage: `url(${background})` }}>
      <div className="login-veil" aria-hidden="true" />

      <section className="login-panel">
        <img className="login-logo" src={logo} alt="ATELIER · Broadcast Production Suite" draggable={false} />

        <p className="login-kicker">Acceso a la suite</p>
        <h1 className="login-title">
          Tu estudio,
          <br />
          listo para emitir.
        </h1>
        <p className="login-copy">Ingresá con tu cuenta para abrir la mesa de producción.</p>

        {oauth ? (
          <>
            <button
              className="login-submit login-oauth"
              type="button"
              onClick={signInWithInfiniHon}
              disabled={busy || oauthBusy}
            >
              {oauthBusy ? 'Esperando al navegador…' : 'Ingresar con InfiniHon'}
            </button>
            <p className="login-oauth-note">
              Se abre tu navegador. La contraseña la escribís en InfiniHon, nunca en ATELIER.
            </p>
          </>
        ) : null}

        <div className="login-separator">
          <span>{oauth ? 'o acceso de prueba' : 'o'}</span>
        </div>

        <form className="login-form" onSubmit={submit} noValidate>
          <label className="login-field">
            <span>Usuario</span>
            <input
              className="login-input"
              name="usuario"
              autoComplete="username"
              autoFocus
              value={user}
              onChange={(event) => {
                setUser(event.target.value);
                if (error) setError('');
              }}
              placeholder="tu usuario"
            />
          </label>

          <label className="login-field">
            <span>Contraseña</span>
            <input
              className="login-input"
              name="contrasena"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                if (error) setError('');
              }}
              placeholder="••••••••"
            />
          </label>

          {error ? (
            <p className="login-error" role="alert">
              {error}
            </p>
          ) : null}

          <button className="login-submit" type="submit" disabled={busy || oauthBusy}>
            {busy ? 'Ingresando…' : 'Ingresar'}
          </button>
        </form>

        <button className="login-skip" type="button" onClick={onEnter} disabled={busy || oauthBusy}>
          Entrar directo a la app
          <span>modo prueba</span>
        </button>

        <p className="login-note">
          {oauth
            ? 'El acceso de prueba sigue disponible: cualquier usuario y contraseña abren la app. El equipo recuerda el ingreso hasta que cierres la sesión desde Ajustes → Proyecto.'
            : 'Acceso de prueba: cualquier usuario y contraseña funcionan. El equipo recuerda el ingreso hasta que cierres la sesión desde Ajustes → Proyecto.'}
        </p>
      </section>

      <footer className="login-foot">ATELIER · Suite de emisión</footer>
    </main>
  );
}
