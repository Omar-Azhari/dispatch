import { describe, expect, it } from '@jest/globals';

import { decideLocationMode } from '../locationMode';

describe('decideLocationMode (permission fallback)', () => {
  it('uses simulated location without asking for any permission', () => {
    expect(decideLocationMode('simulated', null)).toEqual({ mode: 'simulated', notice: null, needsSettings: false });
  });

  it('uses device location only when foreground permission is granted', () => {
    expect(decideLocationMode('device', { status: 'granted', granted: true, canAskAgain: true }).mode).toBe('device');
  });

  it('falls back to simulated with an explanation when the driver declines', () => {
    const d = decideLocationMode('device', { status: 'denied', granted: false, canAskAgain: true });
    expect(d.mode).toBe('simulated');
    expect(d.notice).toMatch(/not granted/);
    expect(d.needsSettings).toBe(false);
  });

  it('points to system settings when the OS will not ask again', () => {
    const d = decideLocationMode('device', { status: 'denied', granted: false, canAskAgain: false });
    expect(d.mode).toBe('simulated');
    expect(d.needsSettings).toBe(true);
    expect(d.notice).toMatch(/system settings/);
  });

  it('falls back when the prompt was dismissed without an answer', () => {
    expect(decideLocationMode('device', { status: 'undetermined', granted: false, canAskAgain: true }).mode).toBe('simulated');
  });

  it('falls back when the permission state is unavailable', () => {
    const d = decideLocationMode('device', null);
    expect(d.mode).toBe('simulated');
    expect(d.notice).toBeTruthy();
  });

  it('does not trust granted=true with a non-granted status', () => {
    expect(decideLocationMode('device', { status: 'denied', granted: true, canAskAgain: true }).mode).toBe('simulated');
  });
});
