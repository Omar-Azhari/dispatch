// Identifier helpers. Random bytes are injected so the module stays pure and testable; the app
// passes expo-crypto's getRandomBytes, tests pass a deterministic source.

export type RandomBytes = (n: number) => Uint8Array;

const URL_SAFE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// Matches clientIDPattern in dispatch/api/internal/app/driver.go.
export const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function urlSafeId(randomBytes: RandomBytes, length = 22, prefix = ''): string {
  const bytes = randomBytes(length);
  let out = prefix;
  for (let i = 0; i < length; i++) {
    out += URL_SAFE[bytes[i] & 63];
  }
  return out;
}

// client_event_id for queued intents: "ev_" + 22 URL-safe characters (132 bits of randomness).
export function newClientEventId(randomBytes: RandomBytes): string {
  return urlSafeId(randomBytes, 22, 'ev_');
}

export function newDeviceId(randomBytes: RandomBytes): string {
  return urlSafeId(randomBytes, 24, 'dev_');
}

export function isValidClientId(id: string): boolean {
  return CLIENT_ID_PATTERN.test(id);
}

// RFC 4122 version 4 UUID from random bytes (location event ids must be UUIDs).
export function uuidV4(randomBytes: RandomBytes): string {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
