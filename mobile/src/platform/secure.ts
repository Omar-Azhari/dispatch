import * as SecureStore from 'expo-secure-store';

import type { Principal } from '../core/types';

// The bearer token lives only in the platform keystore (Keychain / Android Keystore-backed
// storage). The principal is cached next to it so the app can open offline.
const TOKEN_KEY = 'dispatch.session.token';
const SESSION_KEY = 'dispatch.session.meta';

export interface StoredSession {
  baseUrl: string;
  token: string;
  principal: Principal;
  expiresAt: string;
}

export async function saveSession(s: StoredSession): Promise<void> {
  await SecureStore.setItemAsync(TOKEN_KEY, s.token, { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY });
  await SecureStore.setItemAsync(
    SESSION_KEY,
    JSON.stringify({ baseUrl: s.baseUrl, principal: s.principal, expiresAt: s.expiresAt }),
    { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY },
  );
}

export async function loadSession(): Promise<StoredSession | null> {
  const [token, meta] = await Promise.all([SecureStore.getItemAsync(TOKEN_KEY), SecureStore.getItemAsync(SESSION_KEY)]);
  if (!token || !meta) return null;
  try {
    const m = JSON.parse(meta) as Omit<StoredSession, 'token'>;
    if (!m.baseUrl || !m.principal) return null;
    return { ...m, token };
  } catch {
    return null;
  }
}

export async function clearSession(): Promise<void> {
  await SecureStore.deleteItemAsync(TOKEN_KEY);
  await SecureStore.deleteItemAsync(SESSION_KEY);
}
