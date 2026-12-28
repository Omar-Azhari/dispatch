// Times are stored and sent as UTC ISO strings and only formatted for display, in the workspace
// time zone (Australia/Melbourne for the demo). Intl applies daylight saving from the IANA
// database, so AEST/AEDT switches are handled without any manual offsets.

export const DEFAULT_TIME_ZONE = 'Australia/Melbourne';

const cache = new Map<string, Intl.DateTimeFormat>();

function fmt(timeZone: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = timeZone + JSON.stringify(opts);
  let f = cache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('en-AU', { timeZone, ...opts });
    cache.set(key, f);
  }
  return f;
}

function parts(d: Date, timeZone: string, opts: Intl.DateTimeFormatOptions): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of fmt(timeZone, opts).formatToParts(d)) out[p.type] = p.value;
  return out;
}

function toDate(v: string | number | Date): Date {
  return v instanceof Date ? v : new Date(v);
}

/** "14:05" in 24-hour time. */
export function formatClock(v: string | number | Date, timeZone = DEFAULT_TIME_ZONE): string {
  const p = parts(toDate(v), timeZone, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return `${p.hour}:${p.minute}`;
}

/** Current wall-clock time, "14:05". */
export function clockNow(timeZone = DEFAULT_TIME_ZONE): string {
  return formatClock(Date.now(), timeZone);
}

/** "Fri 25 Dec". */
export function formatDay(v: string | number | Date, timeZone = DEFAULT_TIME_ZONE): string {
  const p = parts(toDate(v), timeZone, { weekday: 'short', day: 'numeric', month: 'short' });
  return `${p.weekday} ${p.day} ${p.month}`;
}

/** "AEDT" or "AEST" (or the zone's short name). */
export function zoneAbbreviation(v: string | number | Date, timeZone = DEFAULT_TIME_ZONE): string {
  const p = parts(toDate(v), timeZone, { timeZoneName: 'short' });
  return p.timeZoneName ?? timeZone;
}

/** "09:00–11:00". */
export function formatWindow(start: string, end: string, timeZone = DEFAULT_TIME_ZONE): string {
  return `${formatClock(start, timeZone)}–${formatClock(end, timeZone)}`;
}

/** "just now", "4 min ago", "2 h 5 min ago". */
export function formatAge(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const s = Math.floor(ms / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest === 0 ? `${h} h ago` : `${h} h ${rest} min ago`;
}
