// All timestamps travel as UTC. Display is always in the workspace zone (Australia/Melbourne for
// the demo), computed with Intl so daylight-saving transitions are handled by the platform's tzdata.

export const DEFAULT_TZ = "Australia/Melbourne";

let zone = DEFAULT_TZ;
export function setDisplayZone(tz: string | undefined) {
  if (tz) zone = tz;
}
export function displayZone() {
  return zone;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(opts: Intl.DateTimeFormatOptions) {
  const key = zone + JSON.stringify(opts);
  let f = fmtCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-AU", { timeZone: zone, ...opts });
    fmtCache.set(key, f);
  }
  return f;
}

const toDate = (v: string | Date) => (typeof v === "string" ? new Date(v) : v);

/** 14:05 */
export function time(v: string | Date | null | undefined) {
  if (!v) return "–";
  return fmt({ hour: "2-digit", minute: "2-digit", hour12: false }).format(toDate(v));
}

/** Wed 25 Dec */
export function day(v: string | Date) {
  return fmt({ weekday: "short", day: "numeric", month: "short" }).format(toDate(v));
}

/** 25 Dec 2026, 14:05 */
export function dateTime(v: string | Date | null | undefined) {
  if (!v) return "–";
  return fmt({
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(toDate(v));
}

/** 14:05:09 */
export function clock(v: Date) {
  return fmt({ hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(v);
}

/** AEDT / AEST for the given instant. */
export function zoneAbbrev(v: Date = new Date()) {
  const part = fmt({ timeZoneName: "short" })
    .formatToParts(v)
    .find((p) => p.type === "timeZoneName");
  return part?.value ?? zone;
}

/** YYYY-MM-DD of the instant in the display zone. */
export function isoDay(v: string | Date = new Date()) {
  const p = parts(toDate(v));
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** Same calendar day in the display zone? */
export function sameDay(a: string | Date, b: string | Date) {
  return isoDay(a) === isoDay(b);
}

/** 14:00–16:30, with the day added when it is not today. */
export function windowLabel(w: { start: string; end: string }, now = new Date()) {
  const prefix = sameDay(w.start, now) ? "" : `${day(w.start)} `;
  return `${prefix}${time(w.start)}–${time(w.end)}`;
}

export function duration(seconds: number) {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

export function age(fromIso: string | null | undefined, now = Date.now()) {
  if (!fromIso) return "never";
  const s = Math.max(0, Math.round((now - new Date(fromIso).getTime()) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

function pad(n: number) {
  return String(n).padStart(2, "0");
}

interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function parts(d: Date): Parts {
  const out: Record<string, number> = {};
  for (const p of fmt({
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d)) {
    if (p.type !== "literal") out[p.type] = Number(p.value);
  }
  return out as unknown as Parts;
}

/** Value for <input type="datetime-local"> showing the instant as display-zone wall time. */
export function toLocalInput(v: string | Date | null | undefined) {
  if (!v) return "";
  const p = parts(toDate(v));
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

/**
 * Converts display-zone wall time ("2027-04-04T02:30") to a UTC ISO string. Returns null when the
 * wall time does not exist (skipped by a DST change). For a repeated hour the earlier instant wins.
 */
export function fromLocalInput(value: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const wallAsUtc = Date.UTC(y, mo - 1, d, h, mi);
  const offsetAt = (t: number) => {
    const p = parts(new Date(t));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t;
  };
  // Try both offsets around the guess; pick the earliest candidate that maps back exactly.
  const candidates = [wallAsUtc - offsetAt(wallAsUtc - 12 * 3600e3), wallAsUtc - offsetAt(wallAsUtc + 12 * 3600e3)]
    .filter((t) => toLocalInput(new Date(t)) === value)
    .sort((a, b) => a - b);
  return candidates.length ? new Date(candidates[0]).toISOString() : null;
}
