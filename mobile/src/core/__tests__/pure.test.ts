import { describe, expect, it } from '@jest/globals';

import { backoffDelay } from '../backoff';
import { checkProofImage, sniffImageType } from '../image';
import { isValidClientId, newClientEventId, newDeviceId, uuidV4 } from '../ids';
import { LocationUplink } from '../locationUplink';
import { haversineMeters, RateGate, simulateTick, stepToward, type SimulatorState } from '../simulate';
import { formatAge, formatClock, formatWindow, zoneAbbreviation } from '../time';
import { validateFailureInput } from '../transitions';
import { ApiError } from '../apiClient';

const seqBytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) & 255);

describe('ids', () => {
  it('generates client ids the server accepts', () => {
    const id = newClientEventId(seqBytes);
    expect(isValidClientId(id)).toBe(true);
    expect(id.length).toBe(25);
    expect(isValidClientId(newDeviceId(seqBytes))).toBe(true);
    expect(isValidClientId('short')).toBe(false);
    expect(isValidClientId('has space in it')).toBe(false);
  });

  it('builds RFC 4122 v4 UUIDs for location events', () => {
    expect(uuidV4(seqBytes)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('backoffDelay', () => {
  const p = { baseMs: 1000, factor: 2, maxMs: 30_000 };
  it('grows exponentially within [d/2, d] and is capped', () => {
    for (let n = 1; n <= 12; n++) {
      const d = Math.min(30_000, 1000 * 2 ** (n - 1));
      expect(backoffDelay(n, p, () => 0)).toBe(d / 2);
      const hi = backoffDelay(n, p, () => 0.999999);
      expect(hi).toBeLessThanOrEqual(d);
      expect(hi).toBeGreaterThan(d * 0.99);
    }
  });
});

describe('validateFailureInput', () => {
  it('requires a listed reason and a note for "other"', () => {
    expect(validateFailureInput(null, '').ok).toBe(false);
    expect(validateFailureInput('refused', '').ok).toBe(true);
    expect(validateFailureInput('other', '').ok).toBe(false);
    expect(validateFailureInput('other', 'Gate locked, no intercom').ok).toBe(true);
    expect(validateFailureInput('refused', 'x'.repeat(501)).ok).toBe(false);
  });
});

describe('proof image checks', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  const heic = Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);

  it('sniffs PNG and JPEG by their magic bytes', () => {
    expect(sniffImageType(png)).toBe('image/png');
    expect(sniffImageType(jpeg)).toBe('image/jpeg');
    expect(sniffImageType(heic)).toBeNull();
  });

  it('enforces the 2 MiB limit and the allowed types', () => {
    expect(checkProofImage(jpeg, 1024)).toEqual({ ok: true, mimeType: 'image/jpeg', sizeBytes: 1024 });
    expect(checkProofImage(jpeg, 2 * 1024 * 1024).ok).toBe(true);
    const big = checkProofImage(jpeg, 2 * 1024 * 1024 + 1);
    expect(big.ok).toBe(false);
    expect(checkProofImage(heic, 1024)).toEqual({ ok: false, message: 'Only PNG or JPEG photos can be attached.' });
    expect(checkProofImage(png, 0).ok).toBe(false);
  });
});

describe('Melbourne time display', () => {
  it('formats in AEDT during summer', () => {
    expect(formatClock('2026-12-24T22:30:00Z')).toBe('09:30');
    expect(zoneAbbreviation('2026-12-24T22:30:00Z')).toBe('AEDT');
  });

  it('handles the April 2026 switch from AEDT to AEST', () => {
    // DST ends Sunday 5 April 2026 at 03:00 AEDT (16:00 UTC on 4 April); clocks go back to 02:00.
    expect(formatClock('2026-04-04T15:59:00Z')).toBe('02:59');
    expect(zoneAbbreviation('2026-04-04T15:59:00Z')).toBe('AEDT');
    expect(formatClock('2026-04-04T16:00:00Z')).toBe('02:00');
    expect(zoneAbbreviation('2026-04-04T16:00:00Z')).toBe('AEST');
  });

  it('handles the October 2026 switch from AEST to AEDT', () => {
    // DST starts Sunday 4 October 2026 at 02:00 AEST (16:00 UTC on 3 October); clocks go to 03:00.
    expect(formatClock('2026-10-03T15:59:00Z')).toBe('01:59');
    expect(formatClock('2026-10-03T16:00:00Z')).toBe('03:00');
  });

  it('formats windows and ages', () => {
    expect(formatWindow('2026-12-24T22:00:00Z', '2026-12-25T00:00:00Z')).toBe('09:00–11:00');
    expect(formatAge(10_000)).toBe('just now');
    expect(formatAge(4 * 60_000)).toBe('4 min ago');
    expect(formatAge(125 * 60_000)).toBe('2 h 5 min ago');
  });
});

describe('simulated location', () => {
  const depot = { lat: -37.8136, lng: 144.9631 };
  const stop = { lat: -37.8, lng: 144.98 };

  it('moves toward the stop by at most one step and stops on arrival', () => {
    const d0 = haversineMeters(depot, stop);
    const p1 = stepToward(depot, stop, 100);
    expect(haversineMeters(depot, p1)).toBeCloseTo(100, -1);
    expect(haversineMeters(p1, stop)).toBeLessThan(d0);
    let s: SimulatorState = { position: depot, target: stop, arrived: false };
    for (let i = 0; i < 1000 && !s.arrived; i++) s = simulateTick(s, stop, 5_000, 12);
    expect(s.arrived).toBe(true);
    expect(s.position).toEqual(stop);
  });

  it('rate-limits fixes to one per five seconds', () => {
    const gate = new RateGate(5_000);
    const accepted = [0, 1_000, 4_999, 5_000, 7_000, 10_000, 14_999, 15_000].filter((t) => gate.tryAcquire(t));
    expect(accepted).toEqual([0, 5_000, 10_000, 15_000]);
  });

  it('buffers fixes while offline and drops them when the shift is not active', async () => {
    let t = 1_000_000;
    let fail: unknown = null;
    const sent: number[] = [];
    let n = 0;
    const uplink = new LocationUplink({
      send: async (events) => {
        if (fail) throw fail;
        sent.push(events.length);
        return { received: events.length, accepted: events.length, duplicates: 0, rejected: [], projection_updated: true, out_of_order: 0, source: 'simulated' };
      },
      newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
      now: () => t,
    });
    expect(uplink.offer({ lat: -37.81, lng: 144.96, recordedAt: t })).toBe(true);
    expect(uplink.offer({ lat: -37.81, lng: 144.96, recordedAt: t + 1000 })).toBe(false); // < 5 s
    fail = new ApiError(503, { code: 'unavailable', message: 'down' });
    await uplink.flush();
    expect(uplink.snapshot.buffered).toBe(1);
    t += 5_000;
    uplink.offer({ lat: -37.81, lng: 144.96, recordedAt: t });
    fail = null;
    await uplink.flush();
    expect(sent).toEqual([2]);
    t += 5_000;
    uplink.offer({ lat: -37.81, lng: 144.96, recordedAt: t });
    fail = new ApiError(409, { code: 'no_active_shift', message: 'Location is only accepted during an active shift with consent.' });
    const st = await uplink.flush();
    expect(st.buffered).toBe(0);
    expect(st.stopped).toBe(true);
  });
});
