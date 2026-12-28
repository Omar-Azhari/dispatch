import * as Location from 'expo-location';

import type { PermissionSnapshot } from '../core/locationMode';

// Foreground-only location. This module deliberately has no background API: the app never calls
// requestBackgroundPermissionsAsync or startLocationUpdatesAsync, and app.json does not declare
// background location permissions.

function snapshot(p: Location.LocationPermissionResponse): PermissionSnapshot {
  const status = p.status === 'granted' ? 'granted' : p.status === 'denied' ? 'denied' : 'undetermined';
  return { status, granted: p.granted, canAskAgain: p.canAskAgain };
}

export async function currentForegroundPermission(): Promise<PermissionSnapshot | null> {
  try {
    return snapshot(await Location.getForegroundPermissionsAsync());
  } catch {
    return null;
  }
}

/** Shows the OS prompt. Call only after the in-app rationale screen. */
export async function requestForegroundPermission(): Promise<PermissionSnapshot | null> {
  try {
    return snapshot(await Location.requestForegroundPermissionsAsync());
  } catch {
    return null;
  }
}

export interface DeviceFix {
  lat: number;
  lng: number;
  accuracyM: number | null;
  recordedAt: number;
}

/** Watches the device position while the app is in the foreground. Returns a stop function. */
export async function watchDevicePosition(onFix: (f: DeviceFix) => void, onError: (message: string) => void): Promise<() => void> {
  const sub = await Location.watchPositionAsync(
    { accuracy: Location.Accuracy.Balanced, timeInterval: 5_000, distanceInterval: 10 },
    (loc) =>
      onFix({
        lat: loc.coords.latitude,
        lng: loc.coords.longitude,
        accuracyM: loc.coords.accuracy ?? null,
        recordedAt: loc.timestamp,
      }),
    (reason) => onError(String(reason)),
  );
  return () => sub.remove();
}
