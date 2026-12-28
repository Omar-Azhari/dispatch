import { describe, expect, it } from '@jest/globals';

import { connectionSummary, type ConnectionInput } from '../connection';

const base: ConnectionInput = {
  networkUp: true,
  lastRequestFailed: false,
  realtime: 'live',
  pending: 0,
  syncing: false,
  authRequired: false,
  fetchedAt: Date.parse('2026-12-24T23:00:00Z'),
  now: Date.parse('2026-12-24T23:00:30Z'),
};

describe('connectionSummary', () => {
  it('reports online with nothing pending', () => {
    const s = connectionSummary(base);
    expect(s).toMatchObject({ tone: 'online', title: 'Online · all changes synced', stale: false });
    expect(s.dataLine).toBe('Data from 10:00 (just now) · live updates on');
  });

  it('reports syncing N pending', () => {
    expect(connectionSummary({ ...base, pending: 3 }).title).toBe('Syncing 3 pending');
  });

  it('reports offline from the OS or from a failed request, with the pending count', () => {
    expect(connectionSummary({ ...base, networkUp: false, pending: 1 }).title).toBe('Offline · 1 change pending');
    expect(connectionSummary({ ...base, lastRequestFailed: true }).tone).toBe('offline');
  });

  it('marks data stale when it is old and live updates are not connected', () => {
    const old = { ...base, now: base.fetchedAt! + 10 * 60_000 };
    expect(connectionSummary(old).stale).toBe(false); // live socket keeps it current
    const s = connectionSummary({ ...old, realtime: 'reconnecting' });
    expect(s.stale).toBe(true);
    expect(s.dataLine).toBe('Data from 10:00 (10 min ago) · live updates paused');
  });

  it('asks to sign in again when the session expired', () => {
    expect(connectionSummary({ ...base, authRequired: true, pending: 2 })).toMatchObject({ tone: 'attention', title: 'Sign in again to sync 2 changes' });
  });
});
