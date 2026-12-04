import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { LoginGate } from './components/LoginGate';
import { UpdateNotice } from './components/UpdateNotice';
import { engine } from './engine/engine';
import {
  addSource,
  createSource,
  getState,
  initState,
  removeSource,
  setAds,
  setStream,
} from './state/store';
import './styles.css';

async function boot() {
  let loaded = null;
  let info: Awaited<ReturnType<Window['atelier']['system']['info']>> | undefined;
  try {
    if (window.atelier) {
      loaded = await window.atelier.config.load();
      info = await window.atelier.system.info();
    }
  } catch (err) {
    console.error('No se pudo cargar la configuración', err);
  }
  initState(loaded, info ? { cpuCount: info.cpuCount, memGB: info.memGB } : undefined);
  window.__atelierBoot = 'listo';
  if (window.atelier?.smoke) {
    (window as unknown as Record<string, unknown>).__atelierSmoke = {
      engine,
      getState,
      createSource,
      addSource,
      removeSource,
      setAds,
      setStream,
    };
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('Falta el contenedor #root');
  createRoot(container).render(
    <React.StrictMode>
      <LoginGate>
        <App />
      </LoginGate>
      {/* Fuera del acceso: el aviso tiene que verse también en la pantalla
          de ingreso, cuando la PC recién se instala o la sesión venció. */}
      <UpdateNotice />
    </React.StrictMode>,
  );
  // Avisa al proceso principal que la UI ya está montada para cerrar el splash.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => window.atelier?.app?.ready?.());
  });
}

void boot();
