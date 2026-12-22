/** Time-zone helpers built on Intl only (no dependencies). All instants are epoch ms (UTC). */

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function isValidTimezone(tz: string): boolean {
  try { fmt(tz); return true; } catch { return false; }
}

export interface LocalParts { y: number; m: number; d: number; h: number; min: number; dow: number }

export function localParts(ms: number, tz: string): LocalParts {
  const p: Record<string, number> = {};
  for (const part of fmt(tz).formatToParts(new Date(ms))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  const dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  return { y: p.year, m: p.month, d: p.day, h: p.hour, min: p.minute, dow };
}

/** Offset (ms) of tz from UTC at the given instant. */
function offsetAt(ms: number, tz: string): number {
  const t = Math.floor(ms / 60000) * 60000;
  const p = localParts(t, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - t;
}

/**
 * Convert a wall-clock time in tz to an instant.
 * DST gap (nonexistent local time, e.g. 02:30 on spring-forward day): resolves to the instant
 * after the gap (the wall clock is pushed forward by the gap length).
 * DST overlap (ambiguous local time on fall-back day): resolves to the first occurrence.
 */
export function zonedToUtc(y: number, m: number, d: number, h: number, min: number, tz: string): number {
  const naive = Date.UTC(y, m - 1, d, h, min);
  // Candidates using the offsets in effect a day before and after; pick those that round-trip.
  const offs = new Set([offsetAt(naive - 86400000, tz), offsetAt(naive + 86400000, tz)]);
  const valid: number[] = [];
  for (const off of offs) {
    const cand = naive - off;
    const lp = localParts(cand, tz);
    if (lp.y === y && lp.m === m && lp.d === d && lp.h === h && lp.min === min) valid.push(cand);
  }
  if (valid.length) return Math.min(...valid);
  // gap: use the offset from before the transition => lands after the gap
  return naive - Math.min(...offs);
}

/** All due instants (epoch ms) in (afterMs, uptoMs] for the schedule definition. */
export function dueTimesBetween(
  times: string[], days: number[], tz: string, afterMs: number, uptoMs: number,
): number[] {
  const out: number[] = [];
  const startDay = localParts(afterMs - 86400000, tz);
  const endDay = localParts(uptoMs + 86400000, tz);
  let cur = Date.UTC(startDay.y, startDay.m - 1, startDay.d);
  const end = Date.UTC(endDay.y, endDay.m - 1, endDay.d);
  for (; cur <= end; cur += 86400000) {
    const dt = new Date(cur);
    if (!days.includes(dt.getUTCDay())) continue;
    for (const t of times) {
      const [hh, mm] = t.split(':').map(Number);
      const due = zonedToUtc(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), hh, mm, tz);
      if (due > afterMs && due <= uptoMs) out.push(due);
    }
  }
  return [...new Set(out)].sort((a, b) => a - b);
}
