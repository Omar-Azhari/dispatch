import { useSyncExternalStore } from 'react';

import { controller, type AppStateSnapshot } from './controller';

export function useAppState(): AppStateSnapshot {
  return useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
}

/** Re-renders every `ms` so relative times ("4 min ago") stay current. */
export function useNow(ms = 15_000): number {
  return useSyncExternalStore(
    (cb) => {
      const t = setInterval(cb, ms);
      return () => clearInterval(t);
    },
    () => Math.floor(Date.now() / ms) * ms,
  );
}
