export type LocationMode = 'simulated' | 'device';

// Subset of expo-location's PermissionResponse, so this module does not import native code.
export interface PermissionSnapshot {
  status: 'granted' | 'denied' | 'undetermined';
  granted: boolean;
  canAskAgain: boolean;
}

export interface ModeDecision {
  mode: LocationMode;
  /** Text shown to the driver when the requested mode could not be used. */
  notice: string | null;
  /** True when the only way to enable device location is the system settings app. */
  needsSettings: boolean;
}

/**
 * Decides the location mode for a shift after the permission step.
 *
 * Simulated mode never needs a permission. Device mode is used only when foreground permission
 * was granted; anything else falls back to simulated with an explanation. Background location is
 * never requested by this app.
 */
export function decideLocationMode(requested: LocationMode, permission: PermissionSnapshot | null): ModeDecision {
  if (requested === 'simulated') {
    return { mode: 'simulated', notice: null, needsSettings: false };
  }
  if (permission && permission.granted && permission.status === 'granted') {
    return { mode: 'device', notice: null, needsSettings: false };
  }
  if (!permission) {
    return {
      mode: 'simulated',
      notice: 'Device location could not be checked on this device. The shift will use simulated location.',
      needsSettings: false,
    };
  }
  if (permission.status === 'denied' && !permission.canAskAgain) {
    return {
      mode: 'simulated',
      notice:
        'Location access is turned off for Dispatch. The shift will use simulated location. To use device location later, allow "While using the app" in system settings.',
      needsSettings: true,
    };
  }
  return {
    mode: 'simulated',
    notice: 'Location permission was not granted. The shift will use simulated location; nothing from your device GPS is shared.',
    needsSettings: false,
  };
}
