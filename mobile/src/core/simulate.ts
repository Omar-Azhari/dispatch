export interface LatLng {
  lat: number;
  lng: number;
}

export const MIN_FIX_INTERVAL_MS = 5_000;

const EARTH_RADIUS_M = 6_371_008.8;

const rad = (d: number) => (d * Math.PI) / 180;

export function haversineMeters(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

/**
 * Moves from `from` toward `to` by at most `stepMeters`, using linear interpolation in lat/lng
 * (accurate enough for city-scale legs). Returns `to` once within one step.
 */
export function stepToward(from: LatLng, to: LatLng, stepMeters: number): LatLng {
  const dist = haversineMeters(from, to);
  if (dist <= stepMeters || dist === 0) return { lat: to.lat, lng: to.lng };
  const t = stepMeters / dist;
  return {
    lat: round6(from.lat + (to.lat - from.lat) * t),
    lng: round6(from.lng + (to.lng - from.lng) * t),
  };
}

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

/** Allows at most one event per interval. */
export class RateGate {
  private last = -Infinity;
  constructor(private readonly minIntervalMs: number = MIN_FIX_INTERVAL_MS) {}

  tryAcquire(now: number): boolean {
    if (now - this.last < this.minIntervalMs) return false;
    this.last = now;
    return true;
  }

  get lastAcquiredAt(): number | null {
    return Number.isFinite(this.last) ? this.last : null;
  }
}

export interface SimulatorState {
  position: LatLng;
  target: LatLng | null;
  arrived: boolean;
}

/**
 * Simulated driving: each tick advances the simulated position toward the target at a fixed
 * speed. The caller supplies the time step, so the simulation is deterministic in tests.
 */
export function simulateTick(state: SimulatorState, target: LatLng | null, elapsedMs: number, speedMps: number): SimulatorState {
  if (!target) return { position: state.position, target: null, arrived: false };
  const step = Math.max(0, speedMps * (elapsedMs / 1000));
  const position = stepToward(state.position, target, step);
  const arrived = position.lat === target.lat && position.lng === target.lng;
  return { position, target, arrived };
}
