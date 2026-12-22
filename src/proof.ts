import { all, get, type DB, type Row } from './db.js';

export type Reason = 'no_proof' | 'not_returned' | 'weight_unchanged' | 'device_offline';
export interface ProofVerdict { satisfied: boolean; reason: Reason; eventId?: string }

export interface ScheduleRules {
  lead_minutes: number;
  require_return: boolean;
  min_weight_decrease_g: number | null;
  accept_external_proof: boolean;
}

/**
 * Decide whether the events recorded for an item satisfy one occurrence of a schedule.
 *
 * Window: [due - lead, endMs]. Rules, in order:
 *  1. A third-party `proof` event in the window satisfies it (if the schedule accepts external proof).
 *  2. Otherwise walk device events (lifted / set_down / weight) and look for a completed lift->set-down cycle.
 *     If a weight decrease is required, baseline = weight reported with `lifted` (else the last known weight)
 *     and the returned weight = weight reported with `set_down`.
 *  3. Not satisfied: report why (still lifted / came back too heavy / nothing yet).
 */
export function evaluateProof(db: DB, itemId: string, rules: ScheduleRules, dueMs: number, endMs: number): ProofVerdict {
  const start = dueMs - rules.lead_minutes * 60000;
  const events = all(db,
    `SELECT * FROM proof_events WHERE item_id=? AND occurred_at>=? AND occurred_at<=? ORDER BY occurred_at, seq`,
    itemId, start, endMs);

  if (rules.accept_external_proof) {
    const ext = events.find((e) => e.type === 'proof');
    if (ext) return { satisfied: true, reason: 'no_proof', eventId: ext.id };
  }

  const prior = get(db,
    `SELECT weight_g FROM proof_events WHERE item_id=? AND occurred_at<? AND weight_g IS NOT NULL
     AND type IN ('weight','set_down') ORDER BY occurred_at DESC, seq DESC LIMIT 1`, itemId, start);
  let lastWeight: number | null = prior?.weight_g ?? null;

  let open: { baseline: number | null; ev: Row } | null = null;
  let sawInsufficient = false;
  const needWeight = rules.min_weight_decrease_g != null;

  for (const e of events) {
    if (e.type === 'weight') { if (!open) lastWeight = e.weight_g; continue; }
    if (e.type === 'lifted') {
      open = { baseline: e.weight_g ?? lastWeight, ev: e };
      if (!rules.require_return && !needWeight) return { satisfied: true, reason: 'no_proof', eventId: e.id };
      continue;
    }
    if (e.type === 'set_down' && open) {
      const returned: number | null = e.weight_g ?? null;
      if (e.weight_g != null) lastWeight = e.weight_g;
      if (!needWeight) return { satisfied: true, reason: 'no_proof', eventId: e.id };
      if (open.baseline != null && returned != null && open.baseline - returned >= rules.min_weight_decrease_g!) {
        return { satisfied: true, reason: 'no_proof', eventId: e.id };
      }
      sawInsufficient = true;
      open = null;
    }
  }
  if (open) return { satisfied: false, reason: 'not_returned' };
  if (sawInsufficient) return { satisfied: false, reason: 'weight_unchanged' };
  return { satisfied: false, reason: 'no_proof' };
}
