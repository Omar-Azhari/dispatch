import type { RealtimeState } from './realtime';
import { formatAge, formatClock } from './time';

export interface ConnectionInput {
  networkUp: boolean | null;
  lastRequestFailed: boolean;
  realtime: RealtimeState;
  pending: number;
  syncing: boolean;
  authRequired: boolean;
  fetchedAt: number | null;
  now: number;
  timeZone?: string;
}

export interface ConnectionSummary {
  tone: 'online' | 'syncing' | 'offline' | 'attention';
  title: string;
  dataLine: string;
  stale: boolean;
}

export const STALE_AFTER_MS = 2 * 60_000;

/** Text for the connection banner. Every state is spelled out; colour only reinforces it. */
export function connectionSummary(i: ConnectionInput): ConnectionSummary {
  const offline = i.networkUp === false || i.lastRequestFailed;
  const age = i.fetchedAt === null ? null : Math.max(0, i.now - i.fetchedAt);
  const stale = age === null || (age > STALE_AFTER_MS && i.realtime !== 'live');
  const live = i.realtime === 'live' ? 'live updates on' : 'live updates paused';
  const dataLine =
    i.fetchedAt === null
      ? 'No data loaded yet'
      : `Data from ${formatClock(i.fetchedAt, i.timeZone)} (${formatAge(age ?? 0)}) · ${live}`;
  const pendingText = `${i.pending} change${i.pending === 1 ? '' : 's'} pending`;

  if (i.authRequired) {
    return { tone: 'attention', title: i.pending ? `Sign in again to sync ${pendingText.replace(' pending', '')}` : 'Sign in again', dataLine, stale };
  }
  if (offline) {
    return { tone: 'offline', title: i.pending ? `Offline · ${pendingText}` : 'Offline', dataLine, stale };
  }
  if (i.pending > 0) {
    return { tone: 'syncing', title: `Syncing ${i.pending} pending`, dataLine, stale };
  }
  return { tone: 'online', title: 'Online · all changes synced', dataLine, stale };
}
