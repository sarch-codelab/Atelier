import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { AccountStatus } from '../types';
import { Login } from './Login';

const ENTERED_KEY = 'atelier.session.entered';

/**
 * Olvida el ingreso recordado.
 *
 * Vive acá y no en Ajustes para que la clave del almacenamiento tenga un solo
 * dueño: quien escriba o borre la marca del acceso lo hace con las mismas
 * reglas (y con el `try` que protege el modo privado).
 */
export function forgetEnteredSession(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(ENTERED_KEY);
  } catch {
    /* almacenamiento bloqueado: no hay nada que borrar */
  }
}

/**
 * Pantalla de acceso.
 *
 * Dos caminos, en este orden:
 *
 *  - **Cuenta de InfiniHon**: solo aparece si el equipo trae emisor y client_id
 *    nativo (`account.status().configured`). El login lo hace el proceso
 *    principal con PKCE y el navegador del sistema; acá no se ve ningún token.
 *  - **Acceso de prueba**: cualquier usuario y contraseña, recordado en el
 *    equipo. Es el respaldo cuando no hay proveedor configurado.
 *
 * El modo smoke arranca directo a la app, para que una compilación pueda
 * probarse sin que alguien tenga que tocar la pantalla.
 */
function alreadyEntered(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.atelier?.smoke) return true;
  try {
    return window.localStorage.getItem(ENTERED_KEY) === '1';
  } catch {
    // Almacenamiento bloqueado: se muestra la pantalla y se sigue sin recordar.
    return false;
  }
}

export function LoginGate({ children }: { children: ReactNode }) {
  const [entered, setEntered] = useState(alreadyEntered);
  const [account, setAccount] = useState<AccountStatus | null>(null);

  useEffect(() => {
    const bridge = window.atelier?.account;
    if (!bridge) return;
    let alive = true;
    bridge
      .status()
      .then((next) => {
        if (alive) setAccount(next);
      })
      .catch(() => {
        // Sin estado de cuenta la pantalla sigue funcionando con el acceso de prueba.
        if (alive) setAccount({ configured: false, signedIn: false, profile: null });
      });
    return () => {
      alive = false;
    };
  }, []);

  const enter = useCallback(() => {
    try {
      window.localStorage.setItem(ENTERED_KEY, '1');
    } catch {
      /* modo privado o almacenamiento deshabilitado */
    }
    setEntered(true);
  }, []);

  const signIn = useCallback(async () => {
    const bridge = window.atelier?.account;
    if (!bridge) {
      return { ok: false, error: 'El acceso con InfiniHon necesita la app de escritorio.' };
    }
    const result = await bridge.login();
    if (result.ok) {
      if (result.status) setAccount(result.status);
      enter();
    }
    return { ok: result.ok, error: result.error };
  }, [enter]);

  // Una sesión de InfiniHon abierta es suficiente aunque este equipo no tenga
  // la marca de ingreso recordado (por ejemplo, tras actualizar la app).
  if (entered || account?.signedIn) return <>{children}</>;

  return <Login onEnter={enter} account={account} onSignIn={signIn} />;
}
