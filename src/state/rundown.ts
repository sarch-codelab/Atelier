import { engine } from '../engine/engine';
import { addLog, getState, setState } from './store';

let timer: number | undefined;
let scheduleTimer: number | undefined;
let scheduledAt: number | null = null;

function clear() {
  if (timer) window.clearInterval(timer);
  timer = undefined;
}

export function startRundown() {
  const st = getState();
  if (!st.rundown.length) {
    addLog('warn', 'La parrilla está vacía: agrega bloques con duración');
    return;
  }
  clear();
  const index = Math.min(st.rundownIndex, st.rundown.length - 1);
  const item = st.rundown[index];
  setState({ rundownRunning: true, rundownIndex: index, rundownRemaining: item.duration, rundownStartAt: null });
  engine.transitionTo(item.sceneId, 'fade', 400);
  addLog('ok', `Parrilla al aire: ${item.title}`);

  timer = window.setInterval(() => {
    const current = getState();
    if (!current.rundownRunning) {
      clear();
      return;
    }
    const remaining = current.rundownRemaining - 1;
    if (remaining > 0) {
      setState({ rundownRemaining: remaining });
      return;
    }
    const next = current.rundownIndex + 1;
    if (next >= current.rundown.length) {
      clear();
      setState({ rundownRunning: false, rundownRemaining: 0, rundownIndex: 0 });
      addLog('ok', 'Parrilla completada');
      return;
    }
    const item2 = current.rundown[next];
    setState({ rundownIndex: next, rundownRemaining: item2.duration });
    engine.transitionTo(item2.sceneId, 'fade', 500);
    addLog('info', `Al aire: ${item2.title}`);
  }, 1000);
}

export function stopRundown() {
  clear();
  setState({ rundownRunning: false, rundownRemaining: 0 });
}

/* ---------------------------------------------------------------- */
/* disparo por horario                                              */
/* ---------------------------------------------------------------- */

const two = (value: number) => String(value).padStart(2, '0');

function clearScheduleTimer() {
  if (scheduleTimer) window.clearInterval(scheduleTimer);
  scheduleTimer = undefined;
  scheduledAt = null;
}

/**
 * Programa el arranque de la parrilla a una hora del reloj.
 *
 * Si la hora ya pasó se toma la del día siguiente: un operador que programa
 * «20:00» a las 20:05 espera la próxima función, no un disparo inmediato.
 */
export function scheduleRundown(hour: number, minute: number) {
  const st = getState();
  if (!st.rundown.length) {
    addLog('warn', 'La parrilla está vacía: agregá bloques antes de programarla');
    return;
  }
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return;
  clearScheduleTimer();
  const now = new Date();
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (at.getTime() <= now.getTime() + 1000) at.setDate(at.getDate() + 1);
  scheduledAt = at.getTime();
  setState({ rundownStartAt: scheduledAt, rundownRunning: false, rundownRemaining: 0 });
  addLog('ok', `Parrilla programada para las ${two(hour)}:${two(minute)}`);
  scheduleTimer = window.setInterval(() => {
    const current = getState();
    if (!current.rundownStartAt) {
      clearScheduleTimer();
      return;
    }
    if (Date.now() < (scheduledAt || 0)) return;
    clearScheduleTimer();
    setState({ rundownStartAt: null, rundownIndex: 0 });
    startRundown();
  }, 1000);
}

export function cancelScheduledRundown() {
  if (!getState().rundownStartAt) return;
  clearScheduleTimer();
  setState({ rundownStartAt: null });
  addLog('info', 'Inicio programado cancelado');
}

export function resetRundown() {
  clear();
  clearScheduleTimer();
  setState({ rundownRunning: false, rundownRemaining: 0, rundownIndex: 0, rundownStartAt: null });
}

export function skipRundownItem() {
  const st = getState();
  if (!st.rundown.length) return;
  const next = Math.min(st.rundownIndex + 1, st.rundown.length - 1);
  const item = st.rundown[next];
  setState({ rundownIndex: next, rundownRemaining: item.duration });
  engine.transitionTo(item.sceneId, 'cut', 0);
}
