import { useSyncExternalStore } from 'react';
import { getLogs, getState, subscribe } from './store';

export function useStore() {
  return useSyncExternalStore(subscribe, getState);
}

export function useLogs() {
  return useSyncExternalStore(subscribe, getLogs);
}
