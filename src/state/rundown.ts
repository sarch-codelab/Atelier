import { engine } from '../engine/engine';
import { addLog, getState, setState } from './store';

let timer: number | undefined;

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
  setState({ rundownRunning: true, rundownIndex: index, rundownRemaining: item.duration });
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

export function resetRundown() {
  clear();
  setState({ rundownRunning: false, rundownRemaining: 0, rundownIndex: 0 });
}

export function skipRundownItem() {
  const st = getState();
  if (!st.rundown.length) return;
  const next = Math.min(st.rundownIndex + 1, st.rundown.length - 1);
  const item = st.rundown[next];
  setState({ rundownIndex: next, rundownRemaining: item.duration });
  engine.transitionTo(item.sceneId, 'cut', 0);
}
