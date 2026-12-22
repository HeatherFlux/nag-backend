import { all, get, run, type DB, type Row } from './db.js';
import { dueTimesBetween } from './localtime.js';
import { evaluateProof, type Reason, type ScheduleRules } from './proof.js';
import { Escalation, type EscalationConfig } from './schemas.js';
import type { EventBus } from './bus.js';
import type { NagNotification } from './channels.js';
import { json, newId, iso } from './util.js';

export interface Notifier { send(accountId: string, n: NagNotification): Promise<void> }

export interface ScheduleRow extends ScheduleRules {
  id: string; account_id: string; item_id: string; name: string; times: string[]; days: number[];
  timezone: string; enabled: boolean; escalation: EscalationConfig; cursor_ms: number;
}

export function parseSchedule(r: Row): ScheduleRow {
  return {
    id: r.id, account_id: r.account_id, item_id: r.item_id, name: r.name,
    times: json(r.times, []), days: json(r.days, []), timezone: r.timezone, enabled: !!r.enabled,
    lead_minutes: r.lead_minutes, require_return: !!r.require_return,
    min_weight_decrease_g: r.min_weight_decrease_g ?? null, accept_external_proof: !!r.accept_external_proof,
    escalation: Escalation.parse(json(r.escalation, {})), cursor_ms: r.cursor_ms,
  };
}

/** Gap (seconds) after the n-th notification (n >= 1): initial * factor^(n-1), never below the floor. */
export function intervalAfter(esc: EscalationConfig, n: number): number {
  return Math.max(esc.min_interval_s, Math.round(esc.initial_interval_s * Math.pow(esc.factor, n - 1)));
}

/** Proof is still accepted for sessions that expired less than this long ago. */
const LATE_PROOF_WINDOW_MS = 24 * 3600 * 1000;
/** Events up to this long after a session's expiry still count towards it. */
const EVENT_SLACK_MS = 3600 * 1000;

export class Engine {
  private ticking = false;
  constructor(private o: { db: DB; bus: EventBus; notifier: Notifier; offlineAfterS: number; log?: (m: string) => void }) {}

  private get db() { return this.o.db; }

  /** Run one pass of the engine. Safe to call at any frequency; all state lives in the database. */
  async tick(now: number): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.materialize(now);
      await this.processOpen(now);
      this.checkOffline(now);
    } finally { this.ticking = false; }
  }

  // 1. turn due times into sessions ------------------------------------------------
  private materialize(now: number) {
    for (const row of all(this.db, 'SELECT * FROM schedules WHERE enabled=1')) {
      const s = parseSchedule(row);
      const dues = dueTimesBetween(s.times, s.days, s.timezone, s.cursor_ms, now);
      for (const due of dues) {
        if (get(this.db, 'SELECT 1 x FROM nag_sessions WHERE schedule_id=? AND due_at=?', s.id, due)) continue;
        const id = newId('nag');
        const expires = due + s.escalation.max_duration_s * 1000;
        const verdict = evaluateProof(this.db, s.item_id, s, due, Math.min(now, expires + EVENT_SLACK_MS));
        let status = 'open', resolution: string | null = null, resolvedAt: number | null = null, by: string | null = null;
        if (verdict.satisfied) { status = 'resolved'; resolution = 'proof'; resolvedAt = now; by = verdict.eventId ?? null; }
        else if (now >= expires) { status = 'expired'; }   // missed entirely while the server was down
        run(this.db,
          `INSERT INTO nag_sessions (id,account_id,schedule_id,item_id,due_at,status,resolution,started_at,expires_at,
            notify_count,next_notify_at,last_reason,resolved_at,resolved_by_event) VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?,?)`,
          id, s.account_id, s.id, s.item_id, due, status, resolution, due, expires,
          status === 'open' ? due + s.escalation.grace_s * 1000 : null, verdict.reason, resolvedAt, by);
        if (status === 'open') this.o.bus.emit(s.account_id, 'nag.started', this.sessionData(id), now);
      }
      if (now > s.cursor_ms) run(this.db, 'UPDATE schedules SET cursor_ms=? WHERE id=?', now, s.id);
    }
  }

  // 2. resolve / expire / notify -----------------------------------------------------
  private async processOpen(now: number) {
    const due: { session: Row; sch: ScheduleRow; reason: Reason }[] = [];
    for (const sess of all(this.db, `SELECT * FROM nag_sessions WHERE status='open' ORDER BY due_at, id`)) {
      const sRow = get(this.db, 'SELECT * FROM schedules WHERE id=?', sess.schedule_id);
      if (!sRow || !sRow.enabled) { this.expire(sess, now); continue; }
      const sch = parseSchedule(sRow);
      const v = evaluateProof(this.db, sess.item_id, sch, sess.due_at, Math.min(now, sess.expires_at + EVENT_SLACK_MS));
      if (v.satisfied) { this.resolve(sess, 'proof', v.eventId ?? null, now); continue; }
      if (now >= sess.expires_at) { this.expire(sess, now); continue; }
      const reason = v.reason === 'no_proof' && this.deviceOffline(sess.item_id, now) ? 'device_offline' : v.reason;
      if (sess.next_notify_at != null && sess.next_notify_at <= now) due.push({ session: sess, sch, reason });
    }

    // overlapping schedules on the same item: one notification per item per tick
    const byItem = new Map<string, typeof due>();
    for (const d of due) byItem.set(d.session.item_id, [...(byItem.get(d.session.item_id) ?? []), d]);
    for (const group of byItem.values()) {
      const [primary, ...rest] = group;
      const level = primary.session.notify_count + 1;
      const next = intervalAfter(primary.sch.escalation, level);
      const item = get(this.db, 'SELECT name FROM items WHERE id=?', primary.session.item_id);
      const n = this.buildNotification(primary, level, next, item?.name ?? 'item', rest.map((r) => r.sch.name), now);
      for (const d of group) {
        const lvl = d.session.notify_count + 1;
        run(this.db, 'UPDATE nag_sessions SET notify_count=?, next_notify_at=?, last_reason=? WHERE id=?',
          lvl, now + intervalAfter(d.sch.escalation, lvl) * 1000, d.reason, d.session.id);
        if (lvl >= 2) this.o.bus.emit(d.sch.account_id, 'nag.escalated', { ...this.sessionData(d.session.id), level: lvl }, now);
      }
      try { await this.o.notifier.send(primary.session.account_id, n); }
      catch (e) { this.o.log?.(`notifier failed: ${e}`); }
    }
  }

  private buildNotification(d: { session: Row; sch: ScheduleRow; reason: Reason }, level: number, nextIn: number,
    itemName: string, also: string[], now: number): NagNotification {
    const overdueMin = Math.max(0, Math.round((now - d.session.due_at) / 60000));
    const text: Record<Reason, string> = {
      no_proof: level === 1 ? `Time for ${itemName} (${d.sch.name}).` : `${itemName} (${d.sch.name}) is ${overdueMin} min overdue. Reminder #${level}.`,
      not_returned: `You picked up ${itemName} but haven't put it back. Put it down to finish.`,
      weight_unchanged: `${itemName} went back at the same weight. It was expected to come back lighter.`,
      device_offline: `${itemName}: the puck is offline, so NAG can't see it. Reconnect it or report proof another way.`,
    };
    return {
      session_id: d.session.id, schedule_id: d.sch.id, schedule_name: d.sch.name, item_id: d.session.item_id,
      item_name: itemName, due_at: new Date(d.session.due_at).toISOString(), level, next_in_s: nextIn, reason: d.reason,
      title: level >= 3 ? `NAG #${level}: ${itemName}` : `NAG: ${itemName}`,
      message: text[d.reason] + (also.length ? ` Also due: ${also.join(', ')}.` : ''), also,
    };
  }

  private resolve(sess: Row, resolution: 'proof' | 'late_proof', eventId: string | null, now: number) {
    run(this.db, `UPDATE nag_sessions SET status='resolved', resolution=?, resolved_at=?, resolved_by_event=?, next_notify_at=NULL WHERE id=?`,
      resolution, now, eventId, sess.id);
    this.o.bus.emit(sess.account_id, 'nag.resolved', this.sessionData(sess.id), now);
  }
  private expire(sess: Row, now: number) {
    run(this.db, `UPDATE nag_sessions SET status='expired', next_notify_at=NULL WHERE id=?`, sess.id);
    this.o.bus.emit(sess.account_id, 'nag.expired', this.sessionData(sess.id), now);
  }

  /**
   * Re-check one item right now. Called by the API after every ingested event so nagging stops
   * immediately instead of at the next tick. Also lets proof that arrives late (a puck uploading a
   * backlog, or someone finally posting proof) resolve recently expired sessions.
   */
  evaluateItem(itemId: string, now: number): string[] {
    const resolved: string[] = [];
    const sessions = all(this.db,
      `SELECT * FROM nag_sessions WHERE item_id=? AND (status='open' OR (status='expired' AND expires_at>=?)) ORDER BY due_at`,
      itemId, now - LATE_PROOF_WINDOW_MS);
    for (const sess of sessions) {
      const sRow = get(this.db, 'SELECT * FROM schedules WHERE id=?', sess.schedule_id);
      if (!sRow) continue;
      const sch = parseSchedule(sRow);
      const v = evaluateProof(this.db, itemId, sch, sess.due_at, Math.min(now, sess.expires_at + EVENT_SLACK_MS));
      if (!v.satisfied) continue;
      this.resolve(sess, sess.status === 'open' ? 'proof' : 'late_proof', v.eventId ?? null, now);
      resolved.push(sess.id);
    }
    return resolved;
  }

  // 3. device health -----------------------------------------------------------------------
  private deviceOffline(itemId: string, now: number): boolean {
    const d = get(this.db, 'SELECT last_seen_at FROM devices WHERE item_id=? ORDER BY last_seen_at DESC LIMIT 1', itemId);
    return !!d && (d.last_seen_at == null || now - d.last_seen_at > this.o.offlineAfterS * 1000);
  }
  private checkOffline(now: number) {
    for (const d of all(this.db, 'SELECT * FROM devices WHERE last_seen_at IS NOT NULL AND offline_notified=0 AND last_seen_at<?',
      now - this.o.offlineAfterS * 1000)) {
      run(this.db, 'UPDATE devices SET offline_notified=1 WHERE id=?', d.id);
      this.o.bus.emit(d.account_id, 'device.offline', { device_id: d.id, name: d.name, item_id: d.item_id, last_seen_at: iso(d.last_seen_at) }, now);
    }
  }

  sessionData(id: string): Record<string, unknown> {
    const s = get(this.db, 'SELECT * FROM nag_sessions WHERE id=?', id)!;
    return {
      session_id: s.id, schedule_id: s.schedule_id, item_id: s.item_id, status: s.status, resolution: s.resolution,
      due_at: iso(s.due_at), notify_count: s.notify_count, reason: s.last_reason,
    };
  }
}
