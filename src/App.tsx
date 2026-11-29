import { useEffect, useState } from 'react';
import { engine } from './engine/engine';
import { useStore } from './state/useStore';
import { addLog, getState, setPreviewScene } from './state/store';
import { TopBar } from './components/TopBar';
import { ScenesPanel } from './components/ScenesPanel';
import { Monitors } from './components/Monitors';
import { RightPanel } from './components/RightPanel';
import { StatusBar } from './components/StatusBar';
import { SettingsModal } from './components/Settings';
import { BroadcastModal } from './components/Broadcast';
import { AddSourceModal } from './components/AddSource';

export default function App() {
  const state = useStore();
  const [, setPulse] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [broadcastOpen, setBroadcastOpen] = useState(false);
  const [addSourceOpen, setAddSourceOpen] = useState(false);

  useEffect(() => {
    const unsubscribeLog = window.atelier?.onLog?.((payload) => {
      if (payload.kind === 'error') addLog('warn', payload.text);
    });
    const pushState = () => {
      const current = getState();
      window.atelier?.remote?.push?.({
        recording: engine.recording,
        recordSeconds: Math.round(engine.recordElapsed() / 1000),
        recordingFile: engine.recordPath ? engine.recordPath.split(/[\\/]/).pop() : null,
        streaming: engine.streaming,
        retrying: engine.isStreamRetrying(),
        adOnAir: engine.isAdOnAir(),
        fps: Math.round(engine.fps),
        scenes: current.scenes.map((scene) => ({
          id: scene.id,
          name: scene.name,
          onAir: scene.id === current.activeSceneId,
        })),
        lastError: engine.lastError,
      });
    };
    pushState();
    const timer = window.setInterval(() => {
      setPulse((value) => value + 1);
      pushState();
    }, 1000);
    return () => {
      unsubscribeLog?.();
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const off = window.atelier?.remote?.onCommand?.((cmd) => {
      const [action, arg] = cmd;
      if (action === 'record-toggle') {
        if (engine.recording) void engine.stopRecording();
        else {
          void engine.startRecording(true).then((result) => {
            if (!result.ok && result.error) addLog('warn', `Control remoto: ${result.error}`);
          });
        }
        return;
      }
      if (action === 'record-start') {
        if (engine.recording) return;
        void engine.startRecording(true).then((result) => {
          if (!result.ok && result.error) addLog('warn', `Control remoto: ${result.error}`);
        });
        return;
      }
      if (action === 'record-stop') {
        if (engine.recording) void engine.stopRecording();
        return;
      }
      if (action === 'scene' && typeof arg === 'string') {
        engine.transitionTo(arg, 'cut', 0);
        return;
      }
      if (action === 'stream-stop') {
        if (engine.streaming || engine.isStreamRetrying()) void engine.stopStreaming();
        return;
      }
      if (action === 'ad-toggle') {
        if (engine.isAdOnAir()) engine.stopAdBreak();
        else void engine.startAdBreak();
      }
    });
    return () => off?.();
  }, []);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && /INPUT|TEXTAREA|SELECT/.test(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const digit = Number(event.key);
      if (digit >= 1 && digit <= 9 && state.scenes[digit - 1]) {
        const scene = state.scenes[digit - 1];
        if (state.studioMode) setPreviewScene(scene.id);
        else engine.transitionTo(scene.id, 'cut', 0);
      }
      if (event.key === 'c' || event.key === 'C') {
        const current = getState();
        if (current.studioMode && current.previewSceneId) engine.transitionTo(current.previewSceneId, 'cut', 0);
      }
      if (event.key === 't' || event.key === 'T') {
        const current = getState();
        if (current.studioMode && current.previewSceneId) engine.transitionTo(current.previewSceneId, 'fade', 400);
      }
      if (event.key === 'a' || event.key === 'A') {
        if (engine.isAdOnAir()) engine.stopAdBreak();
        else void engine.startAdBreak();
      }
      if (event.key === 'r' || event.key === 'R') {
        const task = engine.recording ? engine.stopRecording() : engine.startRecording();
        void task.then((result) => {
          if (!result.ok && result.error && result.error !== 'cancelado') addLog('error', result.error);
        });
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [state.scenes, state.studioMode]);

  return (
    <div className="app">
      <TopBar onSettings={() => setSettingsOpen(true)} onBroadcast={() => setBroadcastOpen(true)} />
      <div className="workspace">
        <aside className="col-left">
          <ScenesPanel onAddSource={() => setAddSourceOpen(true)} />
        </aside>
        <main className="col-center">
          <Monitors onAddSource={() => setAddSourceOpen(true)} />
        </main>
        <aside className="col-right">
          <RightPanel />
        </aside>
      </div>
      <StatusBar />
      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} />}
      {broadcastOpen && (
        <BroadcastModal
          onClose={() => setBroadcastOpen(false)}
          onOpenSettings={() => {
            setBroadcastOpen(false);
            setSettingsOpen(true);
          }}
        />
      )}
      {addSourceOpen && <AddSourceModal onClose={() => setAddSourceOpen(false)} />}
    </div>
  );
}
